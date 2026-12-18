import {
  h,
  append,
  clear,
  setChildren,
  icon,
  cardEl,
  miniCard,
  rankName,
  powerName,
  teamName,
  teamClass,
  cardName,
  cardsName,
  escapeHtml,
} from './dom.js';
import { RULES_HTML } from './rules.js';

// ============================================================================
// 存储、身份与全局状态
// ============================================================================

const PID_KEY = 'pyh_pid';
const NICK_KEY = 'pyh_nickname';
const CODE_RE = /^[A-Z0-9]{4}$/;

function safeGet(store, key) {
  try {
    return store.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(store, key, value) {
  try {
    store.setItem(key, value);
  } catch {
    /* 隐私模式下可能不可写，忽略 */
  }
}

function makePlayerId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function makeRandomNickname() {
  const adjectives = ['手气旺', '爱配合', '稳一手', '快乐', '不慌', '牌桌小', '逢配必', '爱炸'];
  const nouns = ['牌友', '掼蛋侠', '小王', '同花顺', '头游', '搭档', '玩家'];
  const adj = adjectives[Math.floor(Math.random() * adjectives.length)];
  const noun = nouns[Math.floor(Math.random() * nouns.length)];
  return `${adj}${noun}${Math.floor(Math.random() * 90 + 10)}`;
}

function sanitizeNickname(raw) {
  let text = String(raw == null ? '' : raw).replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(text);
  return chars.slice(0, 12).join('');
}

let storedPid = safeGet(sessionStorage, PID_KEY);
if (!/^[A-Za-z0-9_-]{8,64}$/.test(storedPid || '')) {
  storedPid = makePlayerId();
  safeSet(sessionStorage, PID_KEY, storedPid);
}
let storedNick = sanitizeNickname(safeGet(localStorage, NICK_KEY));
if (!storedNick) {
  storedNick = makeRandomNickname();
  safeSet(localStorage, NICK_KEY, storedNick);
}

function readInviteCode() {
  try {
    const raw = new URLSearchParams(window.location.search).get('room');
    const code = String(raw || '').trim().toUpperCase();
    return CODE_RE.test(code) ? code : null;
  } catch {
    return null;
  }
}

function removeQueryParam() {
  try {
    if (window.location.search) {
      window.history.replaceState(null, '', window.location.pathname);
    }
  } catch {
    /* ignore */
  }
}

const initialInvite = readInviteCode();

const state = {
  config: {
    defaultTurnSeconds: 60,
    turnSecondsOptions: [15, 30, 45, 60, 90, 120],
    minTurnSeconds: 5,
    maxTurnSeconds: 300,
    hostGraceSeconds: 20,
    maxNameLength: 12,
    roomCodeLength: 4,
    maxMembers: 16,
  },
  playerId: storedPid,
  nickname: storedNick,
  socket: null,
  connected: false,
  everConnected: false,
  sessionReady: false,
  view: 'home',
  renderedView: null,
  renderedStatus: '',
  room: null,
  inviteCode: initialInvite,
  inviteAttempted: false,
  inviteJoining: false,
  selected: new Set(),
  clockOffset: 0,
  ui: {
    preview: null,
    previewLoading: false,
    previewSeq: 0,
    declaredType: null,
    busy: false,
    creating: false,
    joining: false,
    modal: null,
    modalSig: '',
    seenResultId: null,
    actionKey: 'none',
    lobbyTurnSeconds: null,
    lobbyCode: initialInvite || '',
    nicknameDraft: '',
    replaced: false,
  },
};

// ============================================================================
// 网络连接
// ============================================================================

function emitAck(event, payload = {}) {
  return new Promise((resolve) => {
    const socket = state.socket;
    if (!socket || !socket.connected) {
      resolve({ ok: false, code: 'OFFLINE', message: '网络尚未连接，请稍候重试' });
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, code: 'TIMEOUT', message: '服务器响应超时，请重试' });
    }, 6500);
    socket.emit(event, payload, (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res && typeof res === 'object' ? res : { ok: false, code: 'NO_RESPONSE', message: '服务器没有返回结果' });
    });
  });
}

function failToast(res, fallback = '操作失败，请稍后重试') {
  toast((res && res.message) || fallback, 'error');
}

function initSocket() {
  if (typeof window.io !== 'function') {
    updateConnUI();
    const banner = document.getElementById('net-banner-text');
    if (banner) banner.textContent = '实时通信脚本加载失败，请刷新页面重试';
    return;
  }
  const socket = window.io({
    auth: { playerId: state.playerId, name: state.nickname },
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 500,
    reconnectionDelayMax: 3000,
    randomizationFactor: 0.5,
    timeout: 10000,
  });
  state.socket = socket;

  socket.on('connect', () => {
    state.connected = true;
    state.everConnected = true;
    updateConnUI();
  });

  socket.on('disconnect', () => {
    state.connected = false;
    state.sessionReady = false;
    state.ui.busy = false;
    updateConnUI();
    if (state.view === 'room') updateTimers();
  });

  socket.on('connect_error', () => {
    state.connected = false;
    updateConnUI();
  });

  socket.on('session:ready', onSessionReady);

  socket.on('session:replaced', () => {
    state.ui.replaced = true;
    state.connected = false;
    state.sessionReady = false;
    state.ui.modal = { type: 'replaced', sig: `replaced:${Date.now()}`, closable: false };
    state.ui.modalSig = '';
    renderManualModal(true);
    updateConnUI();
  });

  socket.on('room:state', onRoomState);

  socket.on('room:notice', (notice) => {
    if (!notice || !notice.message) return;
    const type = notice.type === 'warning' ? 'warning' : notice.type === 'success' ? 'success' : 'info';
    // 入场、落座、离开、改设置等常规变化已经体现在界面上，不再逐个弹 toast 避免遮挡操作区
    if (type === 'info') return;
    if (notice.message.includes('全员已选择“再来一局”')) return;
    toast(notice.message, type);
  });

  socket.on('room:timer', onRoomTimer);

  socket.on('room:dissolved', onRoomDissolved);
}

function onSessionReady(payload) {
  if (!payload) return;
  state.sessionReady = true;
  if (payload.playerId && payload.playerId !== state.playerId) {
    state.playerId = payload.playerId;
    safeSet(sessionStorage, PID_KEY, state.playerId);
  }
  if (Array.isArray(payload.hostGrace) && payload.hostGrace.length) {
    state.config.hostGraceSeconds = payload.hostGrace[0];
  }
  if (!payload.resumed) {
    // 之前在这个标签页里待过的房间已经不存在（服务器重启、被解散、或超时）
    if (state.room) {
      state.room = null;
      resetRoomUi();
      state.view = 'lobby';
      renderApp();
      toast('房间已解散或已失效，已返回大厅', 'warning');
    } else if (state.view === 'room') {
      state.view = 'lobby';
      resetRoomUi();
      renderApp();
    }
    if (state.inviteCode && !state.inviteAttempted && !state.room) {
      attemptInviteJoin();
    }
  }
  updateConnUI();
}

function attemptInviteJoin() {
  const code = state.inviteCode;
  if (!code) return;
  state.inviteAttempted = true;
  state.inviteJoining = true;
  state.ui.lobbyCode = code;
  state.view = 'lobby';
  removeQueryParam();
  renderApp();
  (async () => {
    const res = await emitAck('room:join', { code, name: state.nickname });
    state.inviteJoining = false;
    if (!res.ok) {
      state.inviteCode = null;
      if (state.view === 'lobby') renderApp();
      toast(res.code === 'ROOM_NOT_FOUND' ? '邀请的房间不存在或已解散，请核对房间号' : res.message, 'error');
    } else {
      state.inviteCode = null;
    }
  })();
}

function onRoomTimer(payload) {
  if (!payload) return;
  if (Number.isFinite(payload.now)) state.clockOffset = payload.now - Date.now();
  const room = state.room;
  if (room && payload.code === room.code) {
    if (payload.hostGraceDeadline !== undefined) room.hostGraceDeadline = payload.hostGraceDeadline;
  }
}

function resetRoomUi() {
  state.selected.clear();
  state.ui.preview = null;
  state.ui.previewLoading = false;
  state.ui.previewSeq += 1;
  state.ui.declaredType = null;
  state.ui.actionKey = 'none';
  state.ui.busy = false;
  state.ui.seenResultId = null;
}

function actionKeyFor(room) {
  if (!room || !room.game) return 'none';
  const g = room.game;
  return [g.gameNumber, g.phase, g.currentSeat, g.myReturn ? g.myReturn.toSeat : '', room.you.seat].join('|');
}

function onRoomState(next) {
  if (!next || !next.you) return;
  const prev = state.room;
  const entering = state.view !== 'room' || !prev || prev.code !== next.code;
  state.clockOffset = (Number.isFinite(next.serverNow) ? next.serverNow : Date.now()) - Date.now();
  if (entering) {
    resetRoomUi();
    state.inviteCode = null;
    state.inviteAttempted = true;
    removeQueryParam();
  }
  const key = actionKeyFor(next);
  if (key !== state.ui.actionKey) {
    state.selected.clear();
    state.ui.preview = null;
    state.ui.previewLoading = false;
    state.ui.previewSeq += 1;
    state.ui.declaredType = null;
  }
  state.ui.actionKey = key;
  if (next.game && Array.isArray(next.game.hand)) {
    const validIds = new Set(next.game.hand.map((c) => c.id));
    for (const id of Array.from(state.selected)) {
      if (!validIds.has(id)) state.selected.delete(id);
    }
  } else {
    state.selected.clear();
  }
  state.room = next;
  state.view = 'room';
  state.ui.busy = false;
  state.ui.creating = false;
  state.ui.joining = false;
  state.ui.lobbyCode = '';
  renderApp();
}

function onRoomDissolved(payload) {
  if (!payload) return;
  const hadRoom = Boolean(state.room);
  state.room = null;
  resetRoomUi();
  state.view = 'lobby';
  if (payload.reason !== 'server_shutdown' || hadRoom) {
    state.ui.modal = {
      type: 'info',
      title: payload.reason === 'server_shutdown' ? '房间已关闭' : '房间已解散',
      message: payload.message || '房主已退出，房间已解散',
      tone: 'warning',
      buttonLabel: '返回大厅',
      sig: `dissolved:${payload.code}:${payload.reason}:${payload.at || Date.now()}`,
    };
    state.ui.modalSig = '';
  }
  renderApp();
  updateConnUI();
}

function updateConnUI() {
  const pill = document.getElementById('conn-pill');
  const text = document.getElementById('conn-text');
  const banner = document.getElementById('net-banner');
  const bannerText = document.getElementById('net-banner-text');
  if (!pill || !text) return;
  pill.classList.remove('is-online', 'is-offline', 'is-connecting', 'is-replaced');
  if (state.ui.replaced) {
    pill.classList.add('is-replaced');
    text.textContent = '已停用';
  } else if (state.connected && state.sessionReady) {
    pill.classList.add('is-online');
    text.textContent = '在线';
  } else if (state.connected) {
    pill.classList.add('is-connecting');
    text.textContent = '同步中';
  } else {
    pill.classList.add('is-offline');
    text.textContent = state.everConnected ? '重连中' : '连接中';
  }
  if (banner && bannerText) {
    if (!state.connected && !state.ui.replaced) {
      banner.hidden = false;
      bannerText.textContent = state.everConnected
        ? '网络连接中断，正在自动重连… 你的座位和手牌会为你保留'
        : '正在连接牌桌服务器…';
    } else {
      banner.hidden = true;
    }
  }
}

// ============================================================================
// Toast / 计时器刷新
// ============================================================================

function toast(message, type = 'info', duration = 3400) {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const text = String(message == null ? '' : message);
  const iconName = type === 'success' ? 'check' : type === 'error' ? 'x' : type === 'warning' ? 'info' : 'info';
  const el = h('div', { class: `toast toast--${type}`, role: 'status' },
    icon(iconName, 17),
    h('span', { class: 'toast-text', text }),
  );
  root.appendChild(el);
  while (root.children.length > 4) root.firstElementChild.remove();
  requestAnimationFrame(() => el.classList.add('is-in'));
  window.setTimeout(() => {
    el.classList.remove('is-in');
    window.setTimeout(() => el.remove(), 240);
  }, duration);
}

function serverNow() {
  return Date.now() + state.clockOffset;
}

function updateTimers() {
  const room = state.room;
  const now = serverNow();
  const graceEls = document.querySelectorAll('[data-grace-countdown]');
  const graceDeadline = room && room.hostGraceDeadline;
  if (graceEls.length) {
    let graceLeft = 0;
    if (room && graceDeadline) graceLeft = Math.max(0, Math.ceil((graceDeadline - now) / 1000));
    for (const el of graceEls) el.textContent = room && graceDeadline ? String(graceLeft) : '';
  }
  if (!room) return;
  const game = room.game;
  let actionKind = 'none';
  let deadline = null;
  let totalMs = 1000;
  if (game) {
    totalMs = Math.max(1, (game.turnSeconds || 30) * 1000);
    if (game.phase === 'playing') {
      actionKind = 'play';
      deadline = game.turnDeadline;
    } else if (game.phase === 'return') {
      actionKind = 'return';
      deadline = game.returnDeadline;
    }
  }
  const remainingMs = deadline ? Math.max(0, deadline - now) : 0;
  const remainingSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const ratio = deadline ? Math.max(0, Math.min(1, remainingMs / totalMs)) : 0;
  const urgent = Boolean(deadline) && remainingSec <= 5 && remainingMs > 0;

  for (const el of document.querySelectorAll('[data-timer-mine]')) {
    let mine = false;
    if (game && room.you.seat !== null) {
      if (game.phase === 'playing') mine = game.currentSeat === room.you.seat;
      else if (game.phase === 'return') mine = Boolean(game.myReturn);
    }
    const wrap = el.closest('.action-timer');
    if (wrap) {
      wrap.classList.toggle('is-hidden', !mine);
      wrap.classList.toggle('is-urgent', mine && urgent);
      wrap.dataset.kind = actionKind;
    }
    const valueEl = el.querySelector('[data-timer-value]');
    if (valueEl) valueEl.textContent = mine && deadline ? String(remainingSec) : '--';
    const labelEl = wrap ? wrap.querySelector('[data-timer-label]') : null;
    if (labelEl) labelEl.textContent = actionKind === 'return' ? '还贡' : '出牌';
    const bar = wrap ? wrap.querySelector('[data-timer-bar]') : null;
    if (bar) bar.style.transform = `scaleX(${mine ? ratio : 0})`;
  }

  for (const el of document.querySelectorAll('[data-seat-timer]')) {
    const seat = Number(el.getAttribute('data-seat-timer'));
    let show = false;
    let secs = 0;
    if (game && Number.isInteger(seat)) {
      if (game.phase === 'playing' && game.currentSeat === seat) {
        show = true;
        secs = remainingSec;
      } else if (game.phase === 'return' && (game.pendingReturnSeats || []).includes(seat)) {
        show = true;
        secs = remainingSec;
      }
    }
    el.hidden = !show;
    if (show) {
      el.querySelector('[data-seat-timer-value]').textContent = String(secs);
      el.classList.toggle('is-urgent', urgent);
      el.dataset.kind = actionKind;
    }
  }

  for (const el of document.querySelectorAll('[data-turn-remaining]')) {
    let show = false;
    let secs = remainingSec;
    if (game && room.you.seat !== null) {
      if (game.phase === 'playing') show = game.currentSeat === room.you.seat;
      else if (game.phase === 'return') show = Boolean(game.myReturn);
    }
    el.textContent = show && deadline ? String(secs) : '';
  }
}

// ============================================================================
// 顶部栏、路由渲染
// ============================================================================

function updateTopbar() {
  const nickName = document.getElementById('nick-name');
  const nickAvatar = document.getElementById('nick-avatar');
  const nickBtn = document.getElementById('nick-btn');
  if (nickName) nickName.textContent = state.nickname;
  if (nickAvatar) nickAvatar.textContent = Array.from(state.nickname)[0] || '玩';
  if (nickBtn) {
    const locked = state.view === 'room' && Boolean(state.room);
    nickBtn.classList.toggle('is-locked', locked);
    nickBtn.setAttribute('title', locked ? '房间内暂不支持修改昵称' : '修改昵称');
  }
  updateConnUI();
}

function renderApp() {
  const app = document.getElementById('app');
  if (!app) return;
  const viewChanged = state.renderedView !== state.view;
  const roomStatus = state.view === 'room' && state.room
    ? `${state.room.status}:${state.room.game ? state.room.game.gameNumber : 'idle'}`
    : '';
  const statusChanged = Boolean(state.renderedStatus && roomStatus && state.renderedStatus !== roomStatus);
  updateTopbar();
  clear(app);
  let viewEl;
  if (state.view === 'room' && state.room) viewEl = renderRoom();
  else if (state.view === 'lobby') viewEl = renderLobby();
  else viewEl = renderHome();
  app.appendChild(viewEl);
  state.renderedView = state.view;
  state.renderedStatus = roomStatus;
  renderResultModal();
  renderManualModal(false);
  updateTimers();
  if (viewChanged || statusChanged) window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
  requestAnimationFrame(() => {
    const log = document.querySelector('.log-list');
    if (log) log.scrollTop = log.scrollHeight;
    const app2 = document.getElementById('app');
    if (app2) app2.classList.remove('is-fading');
  });
}

// ============================================================================
// 首页
// ============================================================================

function enterGuandanLobby() {
  state.view = 'lobby';
  state.inviteCode = null;
  renderApp();
}

function heroCard(rank, suit, extraClass) {
  return cardEl(
    { id: `hero-${rank}-${suit}`, rank, suit, deck: 0 },
    { staticCard: true, size: 'hero', levelRank: 7, extraClass, showBadge: true },
  );
}

function renderHome() {
  const wrap = h('div', { class: 'view view-home' });

  const fan = h('div', { class: 'hero-fan', 'aria-hidden': 'true' },
    heroCard(10, 'S', 'hero-card--1'),
    heroCard(11, 'S', 'hero-card--2'),
    heroCard(12, 'S', 'hero-card--3'),
    heroCard(13, 'S', 'hero-card--4'),
    heroCard(14, 'S', 'hero-card--5'),
  );
  const wildCard = cardEl(
    { id: 'hero-wild', rank: 7, suit: 'H', deck: 0 },
    { staticCard: true, size: 'hero', levelRank: 7, extraClass: 'hero-wild-card' },
  );
  const visual = h('div', { class: 'hero-visual', 'aria-hidden': 'true' },
    h('div', { class: 'hero-ring hero-ring--one' }),
    h('div', { class: 'hero-ring hero-ring--two' }),
    fan,
    h('div', { class: 'hero-wild-wrap' }, wildCard),
    h('div', { class: 'hero-chip hero-chip--a' }, icon('users', 15), h('span', { text: '4 人真人在线' })),
    h('div', { class: 'hero-chip hero-chip--b' }, icon('spark', 15), h('span', { text: '红桃级牌 = 逢人配' })),
    h('div', { class: 'hero-chip hero-chip--c' }, icon('shield', 15), h('span', { text: '刷新不掉线' })),
  );

  const hero = h('section', { class: 'hero' },
    h('div', { class: 'hero-copy' },
      h('div', { class: 'eyebrow' }, h('span', { class: 'eyebrow-dot' }), '真人在线 · 好友开房 · 实时对战'),
      h('h1', { class: 'hero-title' }, '把牌桌，搬进', h('br'), h('span', { class: 'gold-text' }, '好友的链接'), '里。'),
      h('p', { class: 'hero-lead' },
        '牌友汇 · 在线掼蛋。两副牌、四位好友、一间专属房间——发个链接就能开局，标准规则、出牌倒计时和实时同步，都替你安排好了。'),
      h('div', { class: 'hero-actions' },
        h('button', { class: 'btn btn-primary btn-lg', type: 'button', id: 'hero-enter-btn', onClick: enterGuandanLobby },
          icon('spade', 20), h('span', { text: '进入掼蛋大厅' }), icon('arrowRight', 18)),
        h('button', { class: 'btn btn-ghost btn-lg', type: 'button', onClick: () => openRulesModal() },
          icon('book', 18), h('span', { text: '先看规则' })),
      ),
      h('div', { class: 'hero-stats' },
        h('div', { class: 'hero-stat' }, h('b', { text: '108' }), h('span', { text: '张两副牌' })),
        h('div', { class: 'hero-stat' }, h('b', { text: '4' }), h('span', { text: '人两两对家' })),
        h('div', { class: 'hero-stat' }, h('b', { text: '60s' }), h('span', { text: '默认出牌倒计时' })),
      ),
    ),
    visual,
  );

  const featured = h('article', { class: 'game-card game-card--featured' },
    h('div', { class: 'game-card-glow', 'aria-hidden': 'true' }),
    h('div', { class: 'game-card-top' },
      h('div', { class: 'game-icon game-icon--guandan' }, icon('spade', 34)),
      h('div', { class: 'game-badges' },
        h('span', { class: 'chip chip--gold' }, '已开放'),
        h('span', { class: 'chip chip--live' }, h('i', { class: 'live-dot' }), '实时联机'),
      ),
    ),
    h('div', { class: 'game-card-body' },
      h('h3', { text: '掼蛋' }),
      h('p', { text: '两副牌 · 四人两两对家 · 从 2 打到 A。逢人配、进贡还贡抗贡、炸弹与同花顺，一套齐全。' }),
      h('div', { class: 'game-tags' },
        h('span', { class: 'tag' }, '4 人房'),
        h('span', { class: 'tag' }, '可旁观'),
        h('span', { class: 'tag' }, '4 位房间号'),
        h('span', { class: 'tag' }, '房主可控'),
      ),
    ),
    h('div', { class: 'game-card-foot' },
      h('div', { class: 'game-meta' }, icon('users', 15), h('span', { text: '好友开房 · 输入房间号或点邀请链接加入' })),
      h('button', { class: 'btn btn-primary', type: 'button', onClick: enterGuandanLobby },
        h('span', { text: '进入大厅' }), icon('arrowRight', 17)),
    ),
  );

  const upcoming = [
    { name: '斗地主', icon: 'crown', color: 'amber', desc: '叫地主、抢地主，三人快节奏对局。' },
    { name: '麻将', icon: 'cards', color: 'teal', desc: '朋友围一桌，随时开局不等人。' },
    { name: '跑得快', icon: 'lightning', color: 'violet', desc: '干脆利落，先把牌出完就赢。' },
  ].map((g) => h('article', { class: 'game-card game-card--soon' },
    h('div', { class: 'game-card-top' },
      h('div', { class: `game-icon game-icon--${g.color}` }, icon(g.icon, 28)),
      h('span', { class: 'chip chip--muted' }, '筹备中'),
    ),
    h('div', { class: 'game-card-body' },
      h('h3', { text: g.name }),
      h('p', { text: g.desc }),
    ),
    h('div', { class: 'game-card-foot' },
      h('span', { class: 'soon-note' }, '敬请期待'),
    ),
  ));

  const games = h('section', { class: 'section' },
    h('div', { class: 'section-head' },
      h('div', {},
        h('div', { class: 'eyebrow' }, h('span', { class: 'eyebrow-dot' }), '游戏大厅'),
        h('h2', { text: '今晚，玩点什么？' }),
      ),
      h('p', { class: 'section-sub', text: '第一个玩法「掼蛋」已经开桌，更多玩法正在赶来的路上。' }),
    ),
    h('div', { class: 'game-grid' }, featured, h('div', { class: 'game-grid-side' }, upcoming)),
  );

  const features = [
    { icon: 'users', title: '真人联机，不唱独角戏', text: '每个座位都是真人，房间状态实时同步，配合、接风、压牌都看得见。' },
    { icon: 'shield', title: '刷新不掉线', text: '牌局在服务端保存。刷新页面或短暂断网后回来，座位、手牌、倒计时都还在。' },
    { icon: 'clock', title: '倒计时防卡死', text: '默认 60 秒一步，房主可调；跟牌超时自动不出，领出超时自动出最小单牌。' },
    { icon: 'crown', title: '房主可控，规矩清楚', text: '四人落座才能开局；只有房主能结束本局；房主退出，房间自动解散并通知所有人。' },
  ];
  const featureSection = h('section', { class: 'section feature-section' },
    h('div', { class: 'feature-grid' }, features.map((f) => h('div', { class: 'feature-card' },
      h('div', { class: 'feature-icon' }, icon(f.icon, 22)),
      h('h3', { text: f.title }),
      h('p', { text: f.text }),
    ))),
  );

  const footer = h('footer', { class: 'home-footer' },
    h('div', { class: 'footer-brand' }, icon('spade', 16), h('span', { text: '牌友汇 · 好友开房，真人在线' })),
    h('p', { text: '房间与牌局状态存放在服务器内存中；服务器重启或维护时，进行中的房间会关闭。' }),
  );

  append(wrap, [hero, games, featureSection, footer]);
  return wrap;
}

// ============================================================================
// 掼蛋大厅：创建房间 / 输入 4 位房间号加入
// ============================================================================

function getTurnOptions() {
  const set = new Set([...(state.config.turnSecondsOptions || []), state.config.defaultTurnSeconds, 15, 30, 45, 60, 90, 120]);
  if (Number.isFinite(state.ui.lobbyTurnSeconds)) set.add(state.ui.lobbyTurnSeconds);
  return Array.from(set)
    .filter((n) => Number.isFinite(n) && n >= (state.config.minTurnSeconds || 5) && n <= (state.config.maxTurnSeconds || 300))
    .sort((a, b) => a - b);
}

function goHomeFromLobby() {
  state.view = 'home';
  state.inviteCode = null;
  state.ui.lobbyCode = '';
  removeQueryParam();
  renderApp();
}

async function handleCreateRoom() {
  if (state.ui.creating || state.ui.joining) return;
  const selectEl = document.getElementById('create-turn-seconds');
  const fallback = state.ui.lobbyTurnSeconds || state.config.defaultTurnSeconds;
  const seconds = selectEl ? Number(selectEl.value) : fallback;
  state.ui.lobbyTurnSeconds = seconds;
  state.ui.creating = true;
  const btn = document.getElementById('lobby-create-btn');
  const label = document.getElementById('lobby-create-label');
  if (btn) btn.disabled = true;
  if (label) label.textContent = '正在创建…';
  const res = await emitAck('room:create', { name: state.nickname, turnSeconds: seconds });
  if (!res.ok) {
    state.ui.creating = false;
    if (btn) btn.disabled = false;
    if (label) label.textContent = '创建房间并进入';
    failToast(res, '创建房间失败，请稍后重试');
  }
}

async function handleJoinRoom() {
  if (state.ui.joining || state.ui.creating) return;
  const input = document.getElementById('join-code-input');
  const code = String(input ? input.value : state.ui.lobbyCode || '').toUpperCase().trim();
  state.ui.lobbyCode = code;
  if (!CODE_RE.test(code)) {
    toast('请输入 4 位字母或数字房间号', 'warning');
    if (input) input.focus();
    return;
  }
  state.ui.joining = true;
  if (input) input.disabled = true;
  const btn = document.getElementById('lobby-join-btn');
  const label = document.getElementById('lobby-join-label');
  if (btn) btn.disabled = true;
  if (label) label.textContent = '正在加入…';
  const res = await emitAck('room:join', { code, name: state.nickname });
  if (!res.ok) {
    state.ui.joining = false;
    if (input) {
      input.disabled = false;
      input.focus();
      input.select();
    }
    if (btn) btn.disabled = !CODE_RE.test(code);
    if (label) label.textContent = '加入房间';
    failToast(res, '加入房间失败');
  }
}

function renderLobby() {
  const wrap = h('div', { class: 'view view-lobby' });
  const inviteBusy = state.inviteJoining;
  const selectedSeconds = state.ui.lobbyTurnSeconds ?? state.config.defaultTurnSeconds;
  const options = getTurnOptions();

  const top = h('div', { class: 'lobby-top' },
    h('button', { class: 'link-back', type: 'button', onClick: goHomeFromLobby },
      icon('arrowLeft', 17), h('span', { text: '返回首页' })),
  );

  const heading = h('div', { class: 'lobby-heading' },
    h('div', {},
      h('div', { class: 'eyebrow' }, h('span', { class: 'eyebrow-dot' }), '掼蛋大厅'),
      h('h1', { text: '开一间房，等好友来。' }),
    ),
    h('p', { text: '创建房间当房主，或输入 4 位房间号加入。四座坐满、所有人准备好后，房主即可开局。' }),
  );

  // ---------- 创建房间 ----------
  const createCard = h('section', { class: 'lobby-card lobby-card--create' },
    h('div', { class: 'lobby-card-head' },
      h('div', { class: 'lobby-card-icon lobby-card-icon--gold' }, icon('crown', 24)),
      h('div', {},
        h('h2', { text: '创建房间' }),
        h('p', { text: '你将成为房主，系统自动生成一个唯一的 4 位房间号。' }),
      ),
    ),
    h('label', { class: 'field-label', for: 'create-turn-seconds' },
      icon('clock', 16), h('span', { text: '每步出牌倒计时' }),
    ),
    h('select', {
      class: 'select', id: 'create-turn-seconds', 'aria-label': '每步出牌倒计时',
      onChange: (e) => { state.ui.lobbyTurnSeconds = Number(e.target.value); },
    }, options.map((n) => h('option', { value: String(n), selected: n === selectedSeconds }, `${n} 秒`))),
    h('p', { class: 'field-hint', text: '默认 60 秒。超时后跟牌自动不出，领出自动打最小单牌，还贡自动还最小合法牌。' }),
    h('button', {
      class: 'btn btn-primary btn-lg btn-block', id: 'lobby-create-btn', type: 'button',
      disabled: inviteBusy || state.ui.creating, onClick: handleCreateRoom,
    }, icon('users', 19), h('span', { id: 'lobby-create-label', text: state.ui.creating ? '正在创建…' : '创建房间并进入' })),
    h('ul', { class: 'lobby-points' },
      h('li', {}, icon('check', 15), h('span', { text: '第一个进入房间的人就是房主' })),
      h('li', {}, icon('check', 15), h('span', { text: '1、3 号位一队；2、4 号位一队' })),
      h('li', {}, icon('check', 15), h('span', { text: '房主可结束本局；房主退出即解散' })),
    ),
  );

  // ---------- 加入房间 ----------
  const prefill = state.inviteJoining ? state.inviteCode || state.ui.lobbyCode : state.ui.lobbyCode;
  const codeInput = h('input', {
    class: 'code-input', id: 'join-code-input', type: 'text', inputmode: 'text',
    maxlength: '4', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false',
    placeholder: '4 位房间号', 'aria-label': '4 位房间号',
    value: prefill || '', disabled: inviteBusy || state.ui.joining,
  });
  const joinBtn = h('button', {
    class: 'btn btn-secondary btn-lg btn-block', id: 'lobby-join-btn', type: 'button',
    disabled: inviteBusy || state.ui.joining || !CODE_RE.test(prefill || ''),
    onClick: handleJoinRoom,
  }, icon('arrowRight', 19), h('span', { id: 'lobby-join-label', text: (state.ui.joining || inviteBusy) ? '正在加入…' : '加入房间' }));
  codeInput.addEventListener('input', () => {
    const value = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    codeInput.value = value;
    state.ui.lobbyCode = value;
    codeInput.classList.toggle('is-complete', CODE_RE.test(value));
    joinBtn.disabled = !CODE_RE.test(value) || state.ui.joining;
  });
  codeInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (CODE_RE.test(codeInput.value)) handleJoinRoom();
    }
  });
  if (CODE_RE.test(prefill || '')) codeInput.classList.add('is-complete');

  const joinCard = h('section', { class: 'lobby-card lobby-card--join' },
    h('div', { class: 'lobby-card-head' },
      h('div', { class: 'lobby-card-icon lobby-card-icon--green' }, icon('users', 24)),
      h('div', {},
        h('h2', { text: '加入房间' }),
        h('p', { text: '输入好友分享的 4 位房间号，字母不区分大小写。' }),
      ),
    ),
    !inviteBusy && state.ui.lobbyCode && state.inviteAttempted && !state.room
      ? h('div', { class: 'invite-hint invite-hint--warn' }, icon('info', 16), h('span', { text: '邀请链接带入的房间号：' + state.ui.lobbyCode + '，确认后点「加入房间」。' }))
      : null,
    h('div', { class: 'code-input-wrap' },
      codeInput,
      h('span', { class: 'code-input-suffix', text: state.inviteJoining ? '加入中…' : '字母 + 数字' }),
    ),
    h('p', { class: 'field-hint', text: '座满后仍可加入旁观，等待有人离开座位后再入座。' }),
    joinBtn,
    h('div', { class: 'join-or' }, h('span', { text: '也可以让好友直接点你分享的邀请链接' })),
  );

  const cards = h('div', { class: 'lobby-grid' }, createCard, joinCard);

  // ---------- 流程说明 ----------
  const steps = [
    { no: '01', title: '建房 / 加入', text: '房主创建房间后，把房间号或邀请链接发给好友；好友输入房间号或点链接进入。' },
    { no: '02', title: '选座 / 准备', text: '四位玩家各自选座，1&3 一队、2&4 一队；四个座位都有人且全部准备后，房主开始游戏。' },
    { no: '03', title: '对局 / 再来一局', text: '每步限时出牌，超时自动处理。结算后可选择“再来一局”或“退出”旁观；房主退出则解散。' },
  ];
  const stepsSection = h('section', { class: 'lobby-steps' },
    steps.map((s) => h('div', { class: 'lobby-step' },
      h('span', { class: 'lobby-step-no', text: s.no }),
      h('div', {},
        h('h3', { text: s.title }),
        h('p', { text: s.text }),
      ),
    )),
  );
  const rulesTeaser = h('div', { class: 'lobby-rules-teaser' },
    h('div', {},
      h('h3', {}, icon('book', 18), h('span', { text: '第一次玩掼蛋？' })),
      h('p', { text: '两副牌 108 张，红桃级牌是逢人配，从 2 打到 A。花一分钟看完牌型与进贡规则，就能上桌。' }),
    ),
    h('button', { class: 'btn btn-ghost', type: 'button', onClick: () => openRulesModal() },
      icon('book', 17), h('span', { text: '查看完整规则' })),
  );

  append(wrap, [top, heading, cards, stepsSection, rulesTeaser]);
  return wrap;
}

// ============================================================================
// 房间公共：顶栏、邀请、旁观列表
// ============================================================================

function inviteUrl(code) {
  return `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(code)}`;
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 尝试降级方案 */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

async function copyInviteLink(code) {
  const ok = await copyText(inviteUrl(code));
  if (ok) toast(`邀请链接已复制，发给好友即可加入房间 ${code}`, 'success');
  else toast(`复制失败，请手动分享链接：${inviteUrl(code)}`, 'warning', 6000);
}

async function shareInvite(code) {
  const url = inviteUrl(code);
  if (typeof navigator.share === 'function') {
    try {
      await navigator.share({
        title: '牌友汇 · 在线掼蛋',
        text: `来牌友汇和我一起打掼蛋！房间号 ${code}，点开链接直接加入。`,
        url,
      });
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
  }
  copyInviteLink(code);
}

function seatInfo(room, seat) {
  return room.seats && room.seats[seat] ? room.seats[seat] : null;
}

function seatName(room, seat) {
  const info = seatInfo(room, seat);
  return info ? info.name : '玩家';
}

function spectatorChips(room, { showEmpty = true } = {}) {
  const list = room.spectators || [];
  if (!list.length) return showEmpty ? h('span', { class: 'muted-text', text: '暂无旁观者' }) : null;
  return h('div', { class: 'spectator-list' }, list.map((s) => h('span', {
    class: `spectator-chip ${s.connected ? '' : 'is-offline'} ${s.isYou ? 'is-you' : ''}`,
  },
    h('i', { class: 'presence-dot' }),
    h('span', { text: s.name }),
    s.isHost ? h('em', { class: 'chip-mini chip-mini--gold', text: '房主' }) : null,
    s.isYou ? h('em', { class: 'chip-mini', text: '你' }) : null,
    !s.connected ? h('em', { class: 'chip-mini chip-mini--muted', text: '离线' }) : null,
  )));
}

function renderRoomHeader(room) {
  const occupied = room.seats.filter(Boolean).length;
  const allSeated = occupied === 4;
  const allReady = allSeated && room.seats.every((s) => s && s.ready);
  const isHost = room.you.isHost;
  const waiting = room.status === 'waiting';
  const canShare = typeof navigator.share === 'function';

  const copyBtn = h('button', { class: 'btn btn-secondary btn-sm', type: 'button', dataset: { action: 'copy' } },
    icon('copy', 16), h('span', { text: '复制邀请链接' }));
  const shareBtn = canShare
    ? h('button', { class: 'btn btn-secondary btn-sm', type: 'button', dataset: { action: 'share' } },
      icon('share', 16), h('span', { text: '分享' }))
    : null;
  const rulesBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button', dataset: { action: 'rules' } },
    icon('book', 16), h('span', { text: '规则' }));

  const headerTop = h('div', { class: 'room-header-main' },
    h('div', { class: 'room-code-block' },
      h('span', { class: 'room-code-cap' }, icon('spade', 13), h('span', { text: '房间号' })),
      h('span', { class: 'room-code', id: 'room-code-text', text: room.code }),
    ),
    h('div', { class: 'room-header-buttons' }, copyBtn, shareBtn, rulesBtn),
  );

  const controls = h('div', { class: 'room-controls' });
  let statusChip;
  if (waiting) {
    if (room.lastResult) statusChip = h('span', { class: 'status-chip status-chip--waiting' }, h('i'), h('span', { text: allReady ? '准备开始下一局' : '等待确认结算' }));
    else statusChip = h('span', { class: 'status-chip status-chip--waiting' }, h('i'), h('span', { text: '等待开局' }));
  } else {
    statusChip = h('span', { class: 'status-chip status-chip--playing' }, h('i'), h('span', { text: `对局中 · 第 ${room.game ? room.game.gameNumber : ''} 局` }));
  }
  controls.appendChild(statusChip);

  if (isHost) {
    if (waiting) {
      const options = getTurnOptions();
      if (!options.includes(room.config.turnSeconds)) options.push(room.config.turnSeconds);
      options.sort((a, b) => a - b);
      controls.appendChild(h('label', { class: 'inline-select', for: 'room-turn-seconds' },
        icon('clock', 15),
        h('span', { class: 'inline-select-label', text: '倒计时' }),
        h('select', { class: 'select select--sm', id: 'room-turn-seconds', 'aria-label': '出牌倒计时' },
          options.map((n) => h('option', { value: String(n), selected: n === room.config.turnSeconds }, `${n} 秒`))),
      ));
      const startDisabled = !allReady || state.ui.busy;
      const startLabel = room.lastResult ? '开始下一局' : '开始游戏';
      controls.appendChild(h('button', {
        class: 'btn btn-primary btn-sm', type: 'button', dataset: { action: 'start' },
        disabled: startDisabled,
        title: !allSeated ? '需要 4 个座位都有人' : (!allReady ? '需要所有在座玩家都准备好' : '开始对局'),
      }, icon('play', 15), h('span', { text: startLabel })));
      controls.appendChild(h('button', {
        class: 'btn btn-danger-ghost btn-sm', type: 'button', dataset: { action: 'dissolve' },
      }, icon('logout', 15), h('span', { text: '解散房间' })));
    } else {
      controls.appendChild(h('span', { class: 'control-hint' }, icon('crown', 14), h('span', { text: '你是房主，可随时结束本局或解散房间' })));
      controls.appendChild(h('button', {
        class: 'btn btn-warning-ghost btn-sm', type: 'button', dataset: { action: 'end-game' },
      }, icon('x', 15), h('span', { text: '结束本局' })));
      controls.appendChild(h('button', {
        class: 'btn btn-danger-ghost btn-sm', type: 'button', dataset: { action: 'dissolve' },
      }, icon('logout', 15), h('span', { text: '解散房间' })));
    }
  } else if (waiting) {
    if (room.you.seat !== null) {
      controls.appendChild(h('button', {
        class: 'btn btn-ghost btn-sm', type: 'button', dataset: { action: 'leave-seat' },
      }, icon('arrowLeft', 15), h('span', { text: '离开座位' })));
    }
    controls.appendChild(h('button', {
      class: 'btn btn-danger-ghost btn-sm', type: 'button', dataset: { action: 'leave-room' },
    }, icon('logout', 15), h('span', { text: '离开房间' })));
  } else {
    controls.appendChild(h('span', { class: 'control-hint' }, icon('info', 14), h('span', { text: '对局中仅房主可结束本局' })));
  }

  return h('section', { class: 'room-header' }, headerTop, controls);
}

// ============================================================================
// 房间：等待 / 选座 / 准备
// ============================================================================

function buildWaitingSeat(room, seat) {
  const info = seatInfo(room, seat);
  const team = seat % 2;
  const teamCls = teamClass(team);
  const partnerSeat = (seat + 2) % 4;
  const viewerSeat = room.you.seat;
  if (!info) {
    const label = viewerSeat !== null ? '换到此位' : '坐下';
    return h('div', { class: `seat-card seat-card--empty ${teamCls}`, dataset: { seat: String(seat), team: String(team) } },
      h('div', { class: 'seat-card-head' },
        h('span', { class: 'seat-number', text: `${seat + 1} 号位` }),
        h('span', { class: `team-tag ${teamCls}` }, h('i'), h('span', { text: teamName(team) })),
      ),
      h('div', { class: 'seat-empty-visual' },
        h('span', { class: 'seat-empty-icon' }, icon('users', 26)),
        h('span', { class: 'seat-empty-title', text: '空位' }),
        h('span', { class: 'seat-empty-sub', text: `与 ${partnerSeat + 1} 号位同队` }),
      ),
      h('button', { class: 'btn btn-secondary btn-sm btn-block', type: 'button', dataset: { action: 'sit', seat: String(seat) }, disabled: state.ui.busy },
        icon('arrowRight', 15), h('span', { text: label })),
    );
  }

  const badges = [];
  if (info.isHost) badges.push(h('span', { class: 'badge badge--gold' }, icon('crown', 12), h('span', { text: '房主' })));
  if (info.isYou) badges.push(h('span', { class: 'badge badge--you', text: '你' }));
  if (viewerSeat !== null && viewerSeat !== seat && ((viewerSeat + 2) % 4) === seat) badges.push(h('span', { class: 'badge badge--partner', text: '你的对家' }));
  if (!info.connected) badges.push(h('span', { class: 'badge badge--offline', text: '离线' }));

  let stateBadge;
  if (info.ready) stateBadge = h('span', { class: 'ready-badge ready-badge--ok' }, icon('check', 13), h('span', { text: '已准备' }));
  else stateBadge = h('span', { class: 'ready-badge ready-badge--wait' }, icon('clock', 13), h('span', { text: room.lastResult ? '等待确认' : '未准备' }));

  const showKick = room.you.isHost && !info.isYou && (!info.ready || !info.connected) && room.status === 'waiting';
  const avatarText = Array.from(info.name || '玩')[0];
  return h('div', { class: `seat-card seat-card--occupied ${teamCls} ${info.isYou ? 'is-you' : ''} ${!info.connected ? 'is-offline' : ''}`, dataset: { seat: String(seat) } },
    h('div', { class: 'seat-card-head' },
      h('span', { class: 'seat-number', text: `${seat + 1} 号位` }),
      h('span', { class: `team-tag ${teamCls}` }, h('i'), h('span', { text: teamName(team) })),
    ),
    h('div', { class: 'seat-card-body' },
      h('div', { class: `avatar avatar--lg ${teamCls}` }, h('span', { text: avatarText })),
      h('div', { class: 'seat-card-info' },
        h('div', { class: 'seat-name-row' }, h('strong', { class: 'seat-name', text: info.name }), badges),
        h('div', { class: 'seat-meta-row' },
          stateBadge,
          h('span', { class: 'seat-partner-note', text: `与 ${partnerSeat + 1} 号位同队` }),
        ),
      ),
    ),
    showKick
      ? h('button', {
        class: 'btn btn-ghost btn-xs seat-kick-btn', type: 'button', dataset: { action: 'kick', seat: String(seat) },
        title: '对方尚未准备或已离线，可以移出座位，把位置让给其他玩家',
      }, icon('x', 13), h('span', { text: '移出座位' }))
      : null,
  );
}

function renderWaitingRoom(room) {
  const occupied = room.seats.filter(Boolean).length;
  const readyCount = room.seats.filter((s) => s && s.ready).length;
  const allReady = occupied === 4 && readyCount === 4;
  const isHost = room.you.isHost;
  const seatsGrid = h('div', { class: 'waiting-seats' }, [0, 1, 2, 3].map((seat) => buildWaitingSeat(room, seat)));

  let statusTitle;
  let statusText;
  let statusTone = 'info';
  if (room.lastResult) {
    if (occupied < 4) {
      statusTitle = '等待补位';
      statusTone = 'wait';
      statusText = '本局已结算，有玩家退出了座位。请等待新玩家入座（或由房主移出未准备/离线玩家后补位）。';
    } else if (!allReady) {
      statusTitle = '等待确认再来一局';
      statusTone = 'wait';
      const waitingNames = room.seats.filter((s) => s && !s.ready).map((s) => seatName(room, s.seat));
      statusText = `等待 ${waitingNames.join('、')} 在结算弹窗中选择「再来一局」或「退出」。全员准备后，房主即可开始下一局。`;
    } else {
      statusTitle = '全员就绪';
      statusTone = 'ok';
      statusText = isHost ? '所有在座玩家都已选择「再来一局」，点击「开始下一局」即可继续。' : '所有在座玩家都已准备好，等待房主开始下一局。';
    }
  } else if (occupied < 4) {
    statusTitle = '等待四位玩家落座';
    statusTone = 'wait';
    statusText = `目前有 ${occupied}/4 位玩家在座。点击空位旁的按钮选座；1、3 号位一队，2、4 号位一队。`;
  } else {
    statusTitle = '四座已满';
    statusTone = isHost ? 'ok' : 'wait';
    statusText = isHost ? '四位玩家都已入座，点击「开始游戏」即可发牌。' : '四位玩家都已入座，等待房主点击「开始游戏」。';
  }

  const startDisabled = !allReady || state.ui.busy;
  const hostActionBlock = isHost
    ? h('div', { class: 'side-action-block' },
      h('button', {
        class: 'btn btn-primary btn-lg btn-block', type: 'button', dataset: { action: 'start' }, disabled: startDisabled,
      }, icon('play', 18), h('span', { text: room.lastResult ? '开始下一局' : '开始游戏' })),
      h('p', { class: 'side-action-hint' },
        allReady ? '四座坐满且全员已准备，可以开局。' : (occupied < 4 ? '需要 4 位玩家在座。' : '需要 4 位玩家在座，且所有在座玩家都已准备。')),
      h('button', { class: 'btn btn-danger-ghost btn-sm btn-block', type: 'button', dataset: { action: 'dissolve' } },
        icon('logout', 15), h('span', { text: '解散房间' })),
    )
    : h('div', { class: 'side-action-block' },
      h('div', { class: 'waiting-host-note' },
        icon('clock', 18),
        h('div', {},
          h('strong', { text: allReady ? '等待房主开始游戏…' : '等待房主操作' }),
          h('p', { text: allReady ? '已经可以开局了，稍等片刻。' : '人齐并全部准备后，房主可以开始对局。' }),
        ),
      ),
      room.you.seat !== null
        ? h('button', { class: 'btn btn-ghost btn-sm btn-block', type: 'button', dataset: { action: 'leave-seat' } },
          icon('arrowLeft', 15), h('span', { text: '离开座位（留在房间旁观）' }))
        : null,
    );

  // 队伍与级数
  const nextRank = room.levels.levelRank;
  const teamRows = [0, 1].map((team) => {
    const members = [0, 1, 2, 3].filter((s) => s % 2 === team).map((s) => {
      const occupant = room.seats[s] ? seatName(room, s) : `${s + 1} 号位空`;
      return h('span', { class: `team-member-chip ${room.seats[s] ? '' : 'is-empty'} ${room.seats[s] && room.seats[s].isYou ? 'is-you' : ''}` }, h('i'), h('span', { text: occupant }));
    });
    const active = room.levels.levelTeam === team;
    return h('div', { class: `team-level-row ${teamClass(team)} ${active ? 'is-active-level' : ''}` },
      h('div', { class: 'team-level-head' },
        h('span', { class: 'team-level-name' }, h('i'), h('span', { text: teamName(team) }), active ? h('em', { class: 'chip-mini chip-mini--gold', text: '下局打这队级牌' }) : null),
        h('span', { class: 'team-level-value', text: rankName(room.levels.teamLevels[team]) }),
      ),
      h('div', { class: 'team-members' }, members),
    );
  });

  const infoPanel = h('aside', { class: 'waiting-side' },
    h('div', { class: `side-card side-card--status side-card--${statusTone}` },
      h('div', { class: 'side-card-heading' },
        h('span', { class: 'side-status-dot' }),
        h('h3', { text: statusTitle }),
      ),
      h('p', { class: 'side-status-text', text: statusText }),
      h('div', { class: 'progress-row' },
        h('div', { class: 'progress-item' },
          h('span', { text: '在座' }), h('strong', { text: `${occupied}/4` }),
        ),
        h('div', { class: 'progress-item' },
          h('span', { text: '已准备' }), h('strong', { text: `${readyCount}/${occupied || 0}` }),
        ),
        h('div', { class: 'progress-item' },
          h('span', { text: '第几局' }), h('strong', { text: `${room.nextGameNumber}` }),
        ),
      ),
      hostActionBlock,
    ),
    h('div', { class: 'side-card' },
      h('h3', { class: 'side-card-title' }, icon('spark', 16), h('span', { text: '级牌与阵容' })),
      h('p', { class: 'side-card-note', text: room.dealsPlayed > 0 ? `已打 ${room.dealsPlayed} 局，下一局打 ${rankName(nextRank)}。` : '双方从 2 开始，首局打 2。' }),
      h('div', { class: 'team-levels' }, teamRows),
    ),
    h('div', { class: 'side-card' },
      h('h3', { class: 'side-card-title' }, icon('eye', 16), h('span', { text: `旁观席 · ${(room.spectators || []).length} 人` })),
      spectatorChips(room),
      h('p', { class: 'side-card-note', text: '座满后加入的玩家自动进入旁观席，空出座位后即可入座。' }),
    ),
    room.you.seat === null
      ? h('div', { class: 'side-card seat-help-card' },
        h('h3', { class: 'side-card-title' }, icon('info', 16), h('span', { text: '你正在旁观' })),
        h('p', { class: 'side-card-note', text: '点击任意空位旁的「坐下」即可入座，也可以等有人离开座位后再补位。房主也可以开始游戏，你将以旁观身份观看。' }),
      )
      : null,
  );

  return h('div', { class: 'waiting-room' },
    h('div', { class: 'waiting-main' },
      h('div', { class: 'waiting-heading' },
        h('h2', { text: '选个位置，等好友来齐。' }),
        h('p', { text: '座位 1 & 3 为红队，座位 2 & 4 为蓝队；对家即队友。可随时点击空位换座。' }),
      ),
      seatsGrid,
    ),
    infoPanel,
  );
}

function renderRoom() {
  const room = state.room;
  if (!room) return renderLobby();
  const wrap = h('div', { class: 'view view-room' });
  if (room.hostGraceDeadline && room.host && !room.host.connected) {
    wrap.appendChild(h('div', { class: 'host-grace-banner', role: 'status' },
      icon('wifi', 18),
      h('span', {},
        '房主掉线了，房间将在 ',
        h('b', { dataset: { graceCountdown: '' } }, '…'),
        ' 秒后自动解散；正在等待房主重新连接…',
      ),
    ));
  }
  wrap.appendChild(renderRoomHeader(room));
  if (room.status === 'waiting' || !room.game) wrap.appendChild(renderWaitingRoom(room));
  else wrap.appendChild(renderPlayingRoom(room));
  wrap.addEventListener('click', onRoomClick);
  wrap.addEventListener('change', onRoomChange);
  return wrap;
}

// ============================================================================
// 对局界面：牌桌三个对家座位、中央出牌区
// ============================================================================

function buildTableSeat(room, seat, position) {
  const g = room.game;
  const info = seatInfo(room, seat);
  const team = seat % 2;
  const teamCls = teamClass(team);
  const viewerSeat = room.you.seat;
  if (!info) {
    return h('div', { class: `table-seat table-seat--${position} table-seat--empty ${teamCls}` }, h('span', { text: `${seat + 1} 号位 · 空位` }));
  }

  const pendingReturnSeats = g.pendingReturnSeats || [];
  const inReturn = g.phase === 'return' && pendingReturnSeats.includes(seat);
  const isTurn = (g.phase === 'playing' && g.currentSeat === seat) || inReturn;
  const action = g.trickActions ? g.trickActions[seat] : null;
  const relation = viewerSeat !== null ? (seat === viewerSeat ? '你' : position === 'top' ? '对家' : '对手') : null;
  const badges = [];
  if (info.isHost) badges.push(h('span', { class: 'badge badge--gold badge--tiny' }, icon('crown', 11), h('span', { text: '房主' })));
  if (info.isYou) badges.push(h('span', { class: 'badge badge--you badge--tiny', text: '你' }));
  if (viewerSeat !== null && position === 'top' && !info.isYou) badges.push(h('span', { class: 'badge badge--partner badge--tiny', text: '对家' }));
  if (!info.connected) badges.push(h('span', { class: 'badge badge--offline badge--tiny', text: '离线' }));

  let statusChip;
  if (info.rankLabel) {
    statusChip = h('span', { class: 'seat-rank-badge' }, icon('trophy', 13), h('span', { text: info.rankLabel }));
  } else {
    statusChip = h('span', { class: 'seat-count' }, icon('cards', 13), h('span', { text: `${info.cardCount == null ? 0 : info.cardCount} 张` }));
  }

  let bubble = null;
  if (inReturn) {
    bubble = h('div', { class: 'seat-action-bubble seat-action-bubble--return' }, icon('clock', 12), h('span', { text: '还贡中…' }));
  } else if (action) {
    if (action.type === 'pass') {
      bubble = h('div', { class: 'seat-action-bubble is-pass' }, h('span', { text: '不出' }));
    } else {
      bubble = h('div', { class: 'seat-action-bubble is-play' },
        h('span', { class: 'action-pattern-label', text: action.pattern ? action.pattern.label : '出牌' }),
        h('span', { class: 'action-cards' },
          action.cards.slice(0, 6).map((c) => miniCard(c, { levelRank: g.levelRank, size: 'tiny' })),
          action.cards.length > 6 ? h('span', { class: 'more-cards', text: `+${action.cards.length - 6}` }) : null,
        ),
      );
    }
  }

  const avatarText = Array.from(info.name || '玩')[0];
  return h('div', {
    class: `table-seat table-seat--${position} ${teamCls} ${info.isYou ? 'is-you' : ''} ${isTurn ? 'is-turn' : ''} ${info.connected ? '' : 'is-offline'} ${info.rankLabel ? 'is-finished' : ''}`,
    dataset: { seat: String(seat) },
  },
    h('div', { class: 'table-seat-main' },
      h('div', { class: `avatar avatar--md ${teamCls} ${isTurn ? 'avatar--active' : ''}` },
        h('span', { text: avatarText }),
        h('span', { class: 'seat-timer', dataset: { seatTimer: String(seat) }, hidden: true },
          icon('clock', 11), h('span', { dataset: { seatTimerValue: '' } }, '--'), h('small', { text: 's' }),
        ),
      ),
      h('div', { class: 'table-seat-info' },
        h('div', { class: 'table-seat-name-row' }, h('strong', { class: 'table-seat-name', text: info.name }), badges),
        h('div', { class: 'table-seat-meta' },
          h('span', { class: `team-tag team-tag--sm ${teamCls}` }, h('i'), h('span', { text: `${seat + 1}号位 · ${teamName(team)}` })),
          relation ? h('span', { class: `relation-tag ${relation === '对家' ? 'is-partner' : relation === '你' ? 'is-you' : ''}`, text: relation }) : null,
          statusChip,
        ),
      ),
    ),
    !info.connected ? h('div', { class: 'seat-offline-note' }, h('span', { text: '离线 · 超时自动处理' })) : null,
    bubble,
  );
}

function turnHintForTopPlay(room, g) {
  const seat = room.you.seat;
  const label = g.topPlay.pattern ? g.topPlay.pattern.label : '牌';
  if (seat === null) return `等待 ${seatName(room, g.currentSeat)} 出牌`;
  const finished = (g.finished || []).find((f) => f.seat === seat);
  if (finished) return '你已出完手牌，等待其他玩家出牌';
  if (g.currentSeat === seat) return `用更大的${label}或炸弹压过它，也可以选择「不出」`;
  return `等待 ${seatName(room, g.currentSeat)} 决定跟牌或不出`;
}

function buildTableCenter(room) {
  const g = room.game;
  const infoBar = h('div', { class: 'center-info' },
    h('span', { class: 'level-pill' }, icon('spark', 14), h('span', { text: `本局打 ${rankName(g.levelRank)}` })),
    h('span', { class: 'center-dot' }),
    h('span', { class: 'center-info-text', text: `第 ${g.gameNumber} 局` }),
    h('span', { class: 'center-dot' }),
    h('span', { class: 'center-info-text', text: `${g.turnSeconds} 秒/步` }),
    g.tribute && g.tribute.anti ? h('span', { class: 'chip chip--gold chip--xs', text: '本局抗贡' }) : null,
  );

  let body;
  if (g.phase === 'return') {
    const entries = (g.tribute && g.tribute.entries) || [];
    body = h('div', { class: 'tribute-box' },
      h('div', { class: 'tribute-title' }, icon('rotate', 18), h('span', { text: '进贡还贡' })),
      h('div', { class: 'tribute-entries' }, entries.map((en) => h('div', { class: 'tribute-row' },
        h('span', { class: 'tribute-person', text: seatName(room, en.fromSeat) }),
        h('span', { class: 'tribute-arrow' }, icon('arrowRight', 14)),
        h('span', { class: 'tribute-person', text: seatName(room, en.toSeat) }),
        miniCard(en.card, { levelRank: g.levelRank, size: 'tiny' }),
        h('span', { class: `tribute-status ${en.returned ? 'is-done' : ''}`, text: en.returned ? '已还贡' : '待还贡' }),
      ))),
      h('p', { class: 'tribute-note' }, '还贡牌不公开：收贡者要还一张不大于 10 的非逢人配牌；还贡完成后由进贡者先出。'),
    );
  } else if (g.topPlay) {
    const ownerTeam = g.topPlay.seat % 2;
    body = h('div', { class: 'top-play' },
      h('div', { class: 'top-play-head' },
        h('span', { class: `play-owner ${teamClass(ownerTeam)}` }, h('i'), h('span', { text: g.topPlay.name })),
        h('span', { class: 'play-pattern', text: g.topPlay.pattern.label }),
        g.topPlay.auto ? h('span', { class: 'play-auto', text: '超时自动' }) : null,
      ),
      h('div', { class: 'top-play-cards' },
        g.topPlay.cards.map((c) => cardEl(c, { staticCard: true, size: 'table', levelRank: g.levelRank, showBadge: true })),
      ),
      h('p', { class: 'top-play-hint', text: turnHintForTopPlay(room, g) }),
    );
  } else {
    const currentName = seatName(room, g.currentSeat);
    const isMyLead = room.you.seat === g.currentSeat;
    body = h('div', { class: 'empty-trick' },
      h('div', { class: 'empty-trick-mark' }, icon('spade', 30)),
      h('strong', { class: 'empty-trick-title', text: '新一轮 · 等待领出' }),
      h('p', { class: 'empty-trick-text', text: isMyLead ? '轮到你先出牌，选好牌后点「出牌」。' : `${currentName} 正在思考先出什么…` }),
    );
  }

  return h('div', { class: 'table-center' }, infoBar, h('div', { class: 'center-body' }, body));
}

// ============================================================================
// 手牌区、牌型提示与出牌/不出/还贡按钮
// ============================================================================

function legalOptionsFromPreview() {
  const preview = state.ui.preview;
  if (!preview || !Array.isArray(preview.patterns)) return [];
  const seen = new Set();
  const out = [];
  for (const pattern of preview.patterns) {
    if (!pattern.canBeat) continue;
    if (seen.has(pattern.type)) continue;
    seen.add(pattern.type);
    out.push(pattern);
  }
  return out;
}

function selectedHandIdsInOrder() {
  const g = state.room && state.room.game;
  if (!g || !Array.isArray(g.hand)) return [];
  return g.hand.filter((c) => state.selected.has(c.id)).map((c) => c.id);
}

function returnSelectedCard() {
  const room = state.room;
  const g = room && room.game;
  if (!g || g.phase !== 'return' || !g.myReturn) return null;
  if (state.selected.size !== 1) return null;
  const id = Array.from(state.selected)[0];
  if (!g.myReturn.eligibleCardIds.includes(id)) return null;
  return (g.hand || []).find((c) => c.id === id) || null;
}

function describeActionStatus(room) {
  const g = room.game;
  const seat = room.you.seat;
  const finished = (g.finished || []).find((f) => f.seat === seat);
  if (g.phase === 'return') {
    if (g.myReturn) {
      return {
        tone: 'is-you',
        icon: 'clock',
        title: '请选择还贡牌',
        sub: `还给 ${g.myReturn.toName} · 不大于 10、且不能是逢人配`,
      };
    }
    const names = (g.pendingReturnSeats || []).map((s) => seatName(room, s)).join('、');
    return { tone: 'is-wait', icon: 'clock', title: '等待还贡', sub: `等待 ${names || '其他玩家'} 还贡…` };
  }
  if (finished) {
    return { tone: 'is-done', icon: 'trophy', title: `你已出完手牌 · ${finished.rankLabel}`, sub: '等待其他玩家出牌，本局结束后查看结算' };
  }
  if (seat === null) {
    return { tone: 'is-wait', icon: 'eye', title: '旁观中', sub: '等待本局结束' };
  }
  if (g.currentSeat === seat) {
    if (!g.topPlay) {
      return { tone: 'is-you', icon: 'play', title: '轮到你出牌', sub: '你是本轮领出者，必须出牌' };
    }
    return {
      tone: 'is-you',
      icon: 'play',
      title: '轮到你出牌',
      sub: `跟牌：压过 ${g.topPlay.name} 的「${g.topPlay.pattern.label}」，或选择不出`,
    };
  }
  if (g.hand && g.hand.length === 0) {
    return { tone: 'is-done', icon: 'trophy', title: '你已出完手牌', sub: '等待其他玩家出牌，本局结束后查看结算' };
  }
  return {
    tone: 'is-wait',
    icon: 'clock',
    title: `等待 ${seatName(room, g.currentSeat)} 出牌`,
    sub: g.topPlay ? `桌面上是「${g.topPlay.pattern.label}」，你可以先理一理手牌` : '新一轮即将开始',
  };
}

function buildActionBar(room) {
  const status = describeActionStatus(room);
  const timer = h('div', { class: 'action-timer is-hidden', dataset: { timerMine: '' } },
    h('span', { class: 'action-timer-label', dataset: { timerLabel: '' } }, '出牌'),
    h('strong', { dataset: { timerValue: '' } }, '--'),
    h('small', { text: '秒' }),
    h('i', { class: 'action-timer-track' }, h('b', { dataset: { timerBar: '' } })),
  );
  const statusEl = h('div', { class: 'action-status' },
    h('span', { class: `turn-orb ${status.tone}` }, icon(status.icon, 18)),
    h('div', { class: 'action-status-text' },
      h('strong', { text: status.title }),
      h('span', { text: status.sub }),
    ),
    timer,
  );
  const controls = h('div', { class: 'action-controls', id: 'action-controls' });
  const bar = h('div', { class: 'action-bar' }, statusEl, controls);
  updateActionArea(controls);
  return bar;
}

function updateActionArea(controlsEl = null) {
  const el = controlsEl || document.getElementById('action-controls');
  if (!el) return;
  clear(el);
  const room = state.room;
  const g = room && room.game;
  const seat = room ? room.you.seat : null;
  if (!room || !g || seat === null) return;
  const busy = state.ui.busy;

  // ---------- 还贡阶段 ----------
  if (g.phase === 'return') {
    if (g.myReturn) {
      const selectedCard = returnSelectedCard();
      const patternBar = h('div', { class: `pattern-bar ${selectedCard ? 'pattern-bar--ok' : 'pattern-bar--muted'}` },
        icon(selectedCard ? 'check' : 'info', 16),
        h('span', {
          text: selectedCard
            ? `已选 ${cardName(selectedCard)}，点「还贡」交给 ${g.myReturn.toName}`
            : `请选择一张牌还给 ${g.myReturn.toName}：不大于 10、且不能是逢人配`,
        }),
      );
      const buttons = h('div', { class: 'action-buttons' },
        h('button', {
          class: 'btn btn-ghost btn-action', type: 'button', dataset: { action: 'clear' },
          disabled: busy || state.selected.size === 0,
        }, '清空'),
        h('button', {
          class: 'btn btn-primary btn-action', type: 'button', dataset: { action: 'return-tribute' },
          disabled: busy || !selectedCard,
        }, busy ? '处理中…' : '还贡'),
      );
      append(el, [patternBar, buttons]);
      return;
    }
    const names = (g.pendingReturnSeats || []).map((s) => seatName(room, s)).join('、');
    el.appendChild(h('div', { class: 'pattern-bar pattern-bar--muted' },
      icon('clock', 16), h('span', { text: `等待 ${names || '其他玩家'} 还贡完成…` })));
    return;
  }

  // ---------- 不是我出牌 ----------
  if (!(g.phase === 'playing' && g.currentSeat === seat && g.hand.length > 0)) {
    let msg;
    if ((g.finished || []).some((f) => f.seat === seat) || g.hand.length === 0) msg = '你已出完手牌，等待本局结束。';
    else msg = '等待其他玩家出牌…';
    el.appendChild(h('div', { class: 'pattern-bar pattern-bar--muted' }, icon('clock', 16), h('span', { text: msg })));
    return;
  }

  // ---------- 轮到我出牌 ----------
  const leading = g.topPlay === null;
  const preview = state.ui.preview;
  const options = legalOptionsFromPreview();
  const previewLoading = state.ui.previewLoading;
  const selectedCount = state.selected.size;
  let patternBar;
  if (selectedCount === 0) {
    patternBar = h('div', { class: 'pattern-bar pattern-bar--muted' },
      icon('cards', 16),
      h('span', { text: leading ? '你是本轮领出者，请选择要出的牌' : '请选择要出的牌，或直接点「不出」' }),
    );
  } else if (previewLoading) {
    patternBar = h('div', { class: 'pattern-bar pattern-bar--muted' }, icon('clock', 16), h('span', { text: '正在判断牌型…' }));
  } else if (!preview) {
    patternBar = h('div', { class: 'pattern-bar pattern-bar--danger' }, icon('info', 16), h('span', { text: '无法判断这手牌，请重新选择' }));
  } else if (!preview.patterns || preview.patterns.length === 0) {
    patternBar = h('div', { class: 'pattern-bar pattern-bar--danger' }, icon('info', 16), h('span', { text: '这手牌不构成合法牌型' }));
  } else if (options.length === 0) {
    patternBar = h('div', { class: 'pattern-bar pattern-bar--danger' },
      icon('info', 16),
      h('span', { text: `这手牌压不过当前的「${preview.target ? preview.target.label : '牌'}」` }),
    );
  } else {
    const activeType = state.ui.declaredType && options.some((o) => o.type === state.ui.declaredType)
      ? state.ui.declaredType
      : options[0].type;
    const active = options.find((o) => o.type === activeType) || options[0];
    patternBar = h('div', { class: 'pattern-bar pattern-bar--ok' },
      h('div', { class: 'pattern-read' },
        icon('check', 16),
        h('span', { class: 'pattern-read-label', text: '牌型' }),
        h('strong', { class: 'pattern-read-name', text: active.label }),
      ),
      options.length > 1
        ? h('div', { class: 'pattern-options' },
          h('span', { class: 'pattern-options-label', text: '可选读法' }),
          options.map((o) => h('button', {
            type: 'button',
            class: `pattern-chip ${o.type === activeType ? 'is-active' : ''}`,
            dataset: { action: 'pick-pattern', patternType: o.type },
            'aria-pressed': o.type === activeType ? 'true' : 'false',
            title: `按「${o.label}」出这手牌`,
          }, o.label)),
        )
        : null,
    );
  }

  const buttons = h('div', { class: 'action-buttons' },
    h('button', {
      class: 'btn btn-ghost btn-action', type: 'button', dataset: { action: 'clear' },
      disabled: busy || selectedCount === 0,
    }, '清空'),
    h('button', {
      class: 'btn btn-secondary btn-action', type: 'button', dataset: { action: 'pass' },
      disabled: busy || leading,
      title: leading ? '你是本轮领出者，必须出牌' : '不出，过牌',
    }, '不出'),
    h('button', {
      class: 'btn btn-primary btn-action btn-action--play', type: 'button', dataset: { action: 'play' },
      disabled: busy || options.length === 0,
    }, busy ? '处理中…' : '出牌'),
  );
  append(el, [patternBar, buttons]);
}

function refreshHandSelection() {
  const row = document.getElementById('hand-row');
  if (row) {
    for (const el of row.querySelectorAll('.playing-card[data-card-id]')) {
      const selected = state.selected.has(el.dataset.cardId);
      el.classList.toggle('is-selected', selected);
      el.setAttribute('aria-pressed', selected ? 'true' : 'false');
    }
  }
  updateActionArea();
}

function onHandCardClick(card) {
  const room = state.room;
  const g = room && room.game;
  if (!g || room.you.seat === null) return;
  if (state.ui.busy) return;
  const seat = room.you.seat;

  if (g.phase === 'return') {
    if (!g.myReturn) {
      toast('现在不需要你还贡，请等待其他玩家', 'info', 1600);
      return;
    }
    if (!g.myReturn.eligibleCardIds.includes(card.id)) {
      toast('还贡只能还不大于 10 的牌，且不能还逢人配', 'warning', 2400);
      return;
    }
    state.selected.clear();
    state.selected.add(card.id);
    state.ui.preview = null;
    state.ui.previewLoading = false;
    state.ui.previewSeq += 1;
    refreshHandSelection();
    return;
  }

  if (g.phase === 'playing' && g.currentSeat === seat) {
    if (state.selected.has(card.id)) state.selected.delete(card.id);
    else state.selected.add(card.id);
    state.ui.declaredType = null;
    state.ui.preview = null;
    state.ui.previewSeq += 1;
    state.ui.previewLoading = state.selected.size > 0;
    refreshHandSelection();
    if (state.selected.size > 0) requestPreview();
    return;
  }

  toast('还没轮到你操作', 'info', 1500);
}

async function requestPreview() {
  const room = state.room;
  const g = room && room.game;
  const ids = selectedHandIdsInOrder();
  state.ui.previewSeq += 1;
  const seq = state.ui.previewSeq;
  if (!g || g.phase !== 'playing' || room.you.seat === null || g.currentSeat !== room.you.seat || ids.length === 0) {
    state.ui.preview = null;
    state.ui.previewLoading = false;
    updateActionArea();
    return;
  }
  state.ui.preview = null;
  state.ui.previewLoading = true;
  const res = await emitAck('game:preview', { cardIds: ids });
  if (seq !== state.ui.previewSeq) return;
  state.ui.previewLoading = false;
  if (!res.ok) {
    state.ui.preview = null;
    updateActionArea();
    return;
  }
  state.ui.preview = {
    leading: Boolean(res.leading),
    target: res.target || null,
    patterns: Array.isArray(res.patterns) ? res.patterns : [],
  };
  const validTypes = new Set(state.ui.preview.patterns.filter((p) => p.canBeat).map((p) => p.type));
  if (state.ui.declaredType && !validTypes.has(state.ui.declaredType)) state.ui.declaredType = null;
  updateActionArea();
}

function buildHandDock(room) {
  const g = room.game;
  const seat = room.you.seat;
  const dock = h('section', { class: 'hand-dock' });
  if (seat === null) {
    dock.appendChild(h('div', { class: 'spectator-dock' },
      h('span', { class: 'spectator-dock-icon' }, icon('eye', 24)),
      h('div', {},
        h('strong', { text: '你正在旁观本局' }),
        h('p', { text: '牌局进行中不能入座或换座；可以围观学习，等本局结束或有人离开座位后再入座。' }),
      ),
    ));
    return dock;
  }

  const finishedInfo = (g.finished || []).find((f) => f.seat === seat);
  const myTurn = g.phase === 'playing' && g.currentSeat === seat && g.hand.length > 0;
  const pendingReturn = g.phase === 'return' && g.myReturn;
  const canAct = myTurn || Boolean(pendingReturn);
  const eligibleSet = pendingReturn ? new Set(g.myReturn.eligibleCardIds) : null;
  const handCount = g.hand.length;

  const topline = h('div', { class: 'hand-topline' },
    h('div', { class: 'hand-owner-wrap' },
      h('span', { class: `hand-owner ${teamClass(seat % 2)}` }, h('i'), h('span', { text: '你的手牌' })),
      h('span', { class: 'hand-seat-note', text: `${seat + 1} 号位 · ${teamName(seat % 2)}` }),
    ),
    h('div', { class: 'hand-count-wrap' },
      h('span', { class: 'hand-count' }, icon('cards', 14), h('span', { text: `${handCount} 张` })),
      pendingReturn ? h('span', { class: 'hand-mode-chip is-return' }, icon('clock', 13), h('span', { text: '还贡选牌' })) : null,
      myTurn ? h('span', { class: 'hand-mode-chip is-play' }, icon('play', 12), h('span', { text: '你的回合' })) : null,
    ),
  );

  let handBody;
  if (handCount === 0) {
    handBody = h('div', { class: 'hand-empty' },
      icon('trophy', 22),
      h('span', { text: finishedInfo ? `你已出完全部手牌，获得${finishedInfo.rankLabel}！` : '你已没有手牌' }),
    );
  } else {
    const cards = g.hand.map((card) => {
      const selected = state.selected.has(card.id);
      const ineligible = Boolean(eligibleSet) && !eligibleSet.has(card.id);
      const dim = !canAct || ineligible || state.ui.busy;
      return cardEl(card, {
        levelRank: g.levelRank,
        selected,
        dim: dim && !selected,
        disabled: !canAct || state.ui.busy,
        onClick: onHandCardClick,
        extraClass: ineligible ? 'is-ineligible' : '',
      });
    });
    handBody = h('div', {
      class: `hand-row ${canAct ? 'is-active' : ''} ${pendingReturn ? 'is-returning' : ''} ${state.ui.busy ? 'is-busy' : ''}`,
      id: 'hand-row', role: 'group', 'aria-label': '你的手牌',
    }, cards);
  }

  append(dock, [topline, handBody, buildActionBar(room)]);
  return dock;
}

// ============================================================================
// 对局底部：本局信息、出牌记录、旁观席
// ============================================================================

function buildLogItem(room, entry) {
  const g = room.game;
  const seat = Number.isInteger(entry.seat) ? entry.seat : null;
  const children = [];
  if (seat !== null) children.push(h('i', { class: `log-dot ${teamClass(seat % 2)}` }));
  children.push(h('span', { class: 'log-text', text: entry.text }));
  if (entry.kind === 'play' && Array.isArray(entry.cards) && entry.cards.length) {
    children.push(h('span', { class: 'log-cards' },
      entry.cards.slice(0, 8).map((c) => miniCard(c, { levelRank: g.levelRank, size: 'tiny' })),
      entry.cards.length > 8 ? h('span', { class: 'more-cards', text: `+${entry.cards.length - 8}` }) : null,
    ));
  } else if (entry.kind === 'tribute' && entry.card) {
    children.push(h('span', { class: 'log-cards' }, miniCard(entry.card, { levelRank: g.levelRank, size: 'tiny' })));
  }
  return h('div', { class: `log-item log-item--${entry.kind || 'info'}` }, children);
}

function buildGameFooter(room) {
  const g = room.game;
  const levelTxt = rankName(g.levelRank);
  const levels = h('div', { class: 'game-levels' }, [0, 1].map((team) => h('div', {
    class: `game-level ${teamClass(team)} ${g.levelTeam === team ? 'is-current' : ''}`,
  },
    h('div', { class: 'game-level-head' },
      h('span', { class: 'game-level-team' }, h('i'), h('span', { text: teamName(team) })),
      g.levelTeam === team ? h('span', { class: 'chip-mini chip-mini--gold', text: '本局打这队级牌' }) : null,
    ),
    h('div', { class: 'game-level-body' },
      h('strong', { class: 'game-level-rank', text: rankName(g.teamLevels[team]) }),
      h('span', { class: 'game-level-suffix', text: '级' }),
    ),
  )));

  let tributeTxt;
  if (!g.tribute || g.tribute.mode === 'none') tributeTxt = '本局不进贡（首局或上一局已中止）';
  else if (g.tribute.anti) tributeTxt = '本局抗贡，未进贡，由头游先出';
  else if (g.phase === 'return') tributeTxt = '本局已进贡，等待收贡者还贡';
  else tributeTxt = '本局已完成进贡与还贡';

  const infoCard = h('section', { class: 'footer-card footer-card--info' },
    h('h3', { class: 'footer-title' }, icon('spark', 16), h('span', { text: '本局信息' })),
    levels,
    h('div', { class: 'info-lines' },
      h('div', { class: 'info-line' }, icon('spark', 14), h('span', { text: `本局打 ${levelTxt}：四张 ${levelTxt} 为级牌，红桃 ${levelTxt} 为逢人配。` })),
      h('div', { class: 'info-line' }, icon('cards', 14), h('span', { text: `第 ${g.gameNumber} 局 · 每步 ${g.turnSeconds} 秒；超时自动不出/自动出最小单牌。` })),
      h('div', { class: 'info-line' }, icon('rotate', 14), h('span', { text: tributeTxt })),
    ),
  );

  const logEntries = (g.log || []).slice(-45);
  const logCard = h('section', { class: 'footer-card footer-card--log' },
    h('h3', { class: 'footer-title' }, icon('book', 16), h('span', { text: '出牌记录' }), h('span', { class: 'footer-title-count', text: `${(g.log || []).length} 条` })),
    h('div', { class: 'log-list', role: 'log', 'aria-label': '出牌记录' },
      logEntries.length ? logEntries.map((entry) => buildLogItem(room, entry)) : h('p', { class: 'muted-text', text: '暂无记录' }),
    ),
  );

  const peopleCard = h('section', { class: 'footer-card footer-card--people' },
    h('h3', { class: 'footer-title' }, icon('eye', 16), h('span', { text: `旁观席 · ${(room.spectators || []).length} 人` })),
    spectatorChips(room),
    h('div', { class: 'people-room-note' },
      h('span', { class: 'people-room-label' }, '房间号'),
      h('strong', { class: 'people-room-code', text: room.code }),
    ),
    h('p', { class: 'side-card-note', text: '对局中不能入座或换座。本局结算后可选择「再来一局」或「退出」；房主退出则房间解散。' }),
  );

  return h('section', { class: 'game-footer' }, infoCard, logCard, peopleCard);
}

function renderPlayingRoom(room) {
  const baseSeat = room.you.seat !== null ? room.you.seat : 0;
  const positions = {
    bottom: baseSeat,
    right: (baseSeat + 1) % 4,
    top: (baseSeat + 2) % 4,
    left: (baseSeat + 3) % 4,
  };
  const stage = h('section', { class: `table-stage ${room.you.seat === null ? 'is-spectator' : ''}` },
    buildTableSeat(room, positions.top, 'top'),
    buildTableSeat(room, positions.left, 'left'),
    buildTableCenter(room),
    buildTableSeat(room, positions.right, 'right'),
    buildTableSeat(room, positions.bottom, 'bottom'),
  );
  return h('div', { class: 'playing-room' },
    stage,
    buildHandDock(room),
    buildGameFooter(room),
  );
}

// ============================================================================
// 房间操作：选座、开始、结束、离开、解散
// ============================================================================

async function doRoomAction(event, payload = {}) {
  if (state.ui.busy) return null;
  state.ui.busy = true;
  updateActionArea();
  const res = await emitAck(event, payload);
  if (!res.ok) {
    state.ui.busy = false;
    updateActionArea();
    failToast(res);
  }
  return res;
}

function handleSit(seat) {
  if (!Number.isInteger(seat)) return;
  doRoomAction('room:sit', { seat });
}

function handleKick(seat) {
  const room = state.room;
  const info = room ? seatInfo(room, seat) : null;
  if (!room || !info) return;
  openConfirm({
    title: `把 ${info.name} 移出 ${seat + 1} 号位？`,
    message: '对方仍会留在房间旁观，座位会空出来，其他玩家（包括你）都可以入座。',
    confirmLabel: '移出座位',
    danger: true,
    onConfirm: async () => {
      closeModal();
      await doRoomAction('room:kickSeat', { seat });
    },
  });
}

function handleStartGame() {
  doRoomAction('room:start');
}

function confirmEndGame() {
  if (!state.room || state.room.you.isHost !== true) return;
  openConfirm({
    title: '结束当前对局？',
    message: '本局将立即作废：不产生胜负结算，也不会产生下一局的进贡。四位玩家仍留在座位上，可以马上重新开始。',
    confirmLabel: '结束本局',
    cancelLabel: '继续对局',
    danger: true,
    onConfirm: async () => {
      closeModal();
      await doRoomAction('room:endGame');
    },
  });
}

function confirmDissolve() {
  const room = state.room;
  if (!room) return;
  if (room.you.isHost !== true) {
    toast('只有房主可以解散房间', 'warning');
    return;
  }
  openConfirm({
    title: '解散房间？',
    message: '你是房主。解散后房间内所有玩家都会立即收到通知并被移出房间，本局进度不会保留。',
    confirmLabel: '解散房间',
    cancelLabel: '先不解散',
    danger: true,
    onConfirm: async () => {
      closeModal();
      await doRoomAction('room:leave');
    },
  });
}

async function handleLeaveSeat() {
  const room = state.room;
  if (!room || state.ui.busy) return;
  if (room.you.isHost) {
    confirmDissolve();
    return;
  }
  if (room.lastResult) state.ui.seenResultId = room.lastResult.id;
  const res = await doRoomAction('room:leaveSeat');
  if (res && res.ok) toast('已离开座位，你仍留在房间旁观', 'success', 2400);
}

async function leaveRoomCompletely(nextView = 'lobby') {
  if (state.ui.busy) return;
  const room = state.room;
  if (!room) {
    state.view = nextView;
    renderApp();
    return;
  }
  state.ui.busy = true;
  const res = await emitAck('room:leave');
  state.ui.busy = false;
  if (!res.ok) {
    failToast(res);
    renderApp();
    return;
  }
  state.room = null;
  resetRoomUi();
  closeResultModalDom();
  state.view = nextView;
  renderApp();
  toast('已离开房间', 'success', 2400);
}

function confirmLeaveRoom(nextView = 'lobby') {
  const room = state.room;
  if (!room) return;
  if (room.you.isHost) {
    confirmDissolve();
    return;
  }
  openConfirm({
    title: '离开房间？',
    message: room.you.seat !== null
      ? '离开后你的座位会被释放，房间不会解散；之后仍可凭房间号重新加入。'
      : '离开后你将从旁观席退出；之后仍可凭房间号重新加入。',
    confirmLabel: '离开房间',
    cancelLabel: '留下',
    danger: false,
    onConfirm: async () => {
      closeModal();
      await leaveRoomCompletely(nextView);
    },
  });
}

function handleBrandClick() {
  if (state.view === 'room' && state.room) {
    const room = state.room;
    if (room.you.isHost) {
      openConfirm({
        title: '退出并解散房间？',
        message: '你是房主，退出将立即解散房间并通知所有玩家，本局进度不会保留。',
        confirmLabel: '退出并解散',
        cancelLabel: '留在房间',
        danger: true,
        onConfirm: async () => {
          closeModal();
          await doRoomAction('room:leave');
        },
      });
    } else if (room.game) {
      toast('对局进行中，只有房主可以结束本局。你可以刷新页面或等待本局结束后再离开。', 'warning', 3000);
    } else {
      openConfirm({
        title: '离开房间并返回首页？',
        message: '离开后你的座位会被释放，房间不会解散；之后仍可凭房间号重新加入。',
        confirmLabel: '离开并返回首页',
        cancelLabel: '留在房间',
        danger: false,
        onConfirm: async () => {
          closeModal();
          await leaveRoomCompletely('home');
        },
      });
    }
    return;
  }
  if (state.view === 'lobby') {
    goHomeFromLobby();
    return;
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function handleNickClick() {
  if (state.view === 'room' && state.room) {
    toast('房间内暂不支持修改昵称，离开房间后即可修改', 'info', 2600);
    return;
  }
  openNicknameModal();
}

async function handleSetTurnSeconds(value, selectEl) {
  const room = state.room;
  if (!room) return;
  if (state.ui.busy) {
    if (selectEl) selectEl.value = String(room.config.turnSeconds);
    return;
  }
  state.ui.busy = true;
  const res = await emitAck('room:setConfig', { turnSeconds: value });
  if (!res.ok) {
    state.ui.busy = false;
    if (selectEl) selectEl.value = String(room.config.turnSeconds);
    failToast(res);
  }
}

function handlePickPattern(type) {
  if (!type) return;
  const options = legalOptionsFromPreview();
  if (!options.some((o) => o.type === type)) return;
  state.ui.declaredType = type;
  updateActionArea();
}

function handleClearSelection() {
  state.selected.clear();
  state.ui.preview = null;
  state.ui.previewLoading = false;
  state.ui.declaredType = null;
  state.ui.previewSeq += 1;
  refreshHandSelection();
}

async function submitPlay() {
  const room = state.room;
  const g = room && room.game;
  if (!room || !g || state.ui.busy) return;
  if (g.phase !== 'playing' || room.you.seat === null || g.currentSeat !== room.you.seat) return;
  const ids = selectedHandIdsInOrder();
  if (ids.length === 0 || state.ui.previewLoading || !state.ui.preview) return;
  if (legalOptionsFromPreview().length === 0) return;
  state.ui.busy = true;
  updateActionArea();
  const res = await emitAck('game:play', { cardIds: ids, declaredType: state.ui.declaredType || null });
  if (!res.ok) {
    state.ui.busy = false;
    updateActionArea();
    failToast(res);
  }
}

async function submitPass() {
  const room = state.room;
  const g = room && room.game;
  if (!room || !g || state.ui.busy) return;
  if (g.phase !== 'playing' || room.you.seat === null || g.currentSeat !== room.you.seat || !g.topPlay) return;
  await doRoomAction('game:pass');
}

async function submitReturn() {
  const room = state.room;
  const g = room && room.game;
  if (!room || !g || state.ui.busy) return;
  const card = returnSelectedCard();
  if (!card) return;
  state.ui.busy = true;
  updateActionArea();
  const res = await emitAck('game:returnTribute', { cardId: card.id });
  if (!res.ok) {
    state.ui.busy = false;
    updateActionArea();
    failToast(res);
  }
}

function onRoomClick(event) {
  const target = event.target.closest ? event.target.closest('[data-action]') : null;
  if (!target || target.disabled) return;
  const room = state.room;
  if (!room) return;
  const action = target.dataset.action;
  switch (action) {
    case 'copy':
      copyInviteLink(room.code);
      break;
    case 'share':
      shareInvite(room.code);
      break;
    case 'rules':
      openRulesModal();
      break;
    case 'sit':
      handleSit(Number(target.dataset.seat));
      break;
    case 'kick':
      handleKick(Number(target.dataset.seat));
      break;
    case 'start':
      handleStartGame();
      break;
    case 'end-game':
      confirmEndGame();
      break;
    case 'dissolve':
      confirmDissolve();
      break;
    case 'leave-seat':
      handleLeaveSeat();
      break;
    case 'leave-room':
      confirmLeaveRoom('lobby');
      break;
    case 'clear':
      handleClearSelection();
      break;
    case 'pass':
      submitPass();
      break;
    case 'play':
      submitPlay();
      break;
    case 'return-tribute':
      submitReturn();
      break;
    case 'pick-pattern':
      handlePickPattern(target.dataset.patternType);
      break;
    default:
      break;
  }
}

function onRoomChange(event) {
  const target = event.target;
  if (target && target.id === 'room-turn-seconds') {
    handleSetTurnSeconds(Number(target.value), target);
  }
}

// ============================================================================
// 通用弹窗：规则、修改昵称、确认、提示、会话被顶替
// ============================================================================

let modalSeq = 0;

function syncBodyModalClass() {
  const resultRoot = document.getElementById('result-root');
  const resultOpen = Boolean(resultRoot && resultRoot.dataset.open === '1');
  const manualOpen = Boolean(state.ui.modal && document.querySelector('#modal-root .modal-overlay'));
  document.body.classList.toggle('has-modal', resultOpen || manualOpen);
}

function closeResultModalDom() {
  const root = document.getElementById('result-root');
  if (!root) return;
  clear(root);
  root.dataset.open = '0';
  root.dataset.sig = '';
  root.classList.remove('is-open');
  syncBodyModalClass();
}

function openModal(modal) {
  const sig = modal.sig || `modal:${++modalSeq}`;
  state.ui.modal = { ...modal, sig, closable: modal.closable !== false };
  state.ui.modalSig = sig;
  renderManualModal(true);
}

function closeModal() {
  const modal = state.ui.modal;
  if (!modal || modal.closable === false) return;
  state.ui.modal = null;
  state.ui.modalSig = '';
  renderManualModal(true);
}

function openRulesModal() {
  openModal({ type: 'rules', title: '掼蛋规则', icon: 'book', closable: true, sig: `rules:${++modalSeq}` });
}

function openNicknameModal() {
  if (state.view === 'room' && state.room) {
    toast('房间内暂不支持修改昵称，离开房间后即可修改', 'info', 2400);
    return;
  }
  openModal({ type: 'nickname', title: '修改昵称', icon: 'edit', closable: true });
}

function openConfirm({ title, message, confirmLabel = '确定', cancelLabel = '取消', danger = false, onConfirm }) {
  openModal({
    type: 'confirm',
    title,
    message,
    confirmLabel,
    cancelLabel,
    danger,
    onConfirm,
    closable: true,
  });
}

function saveNicknameFromModal() {
  const input = document.getElementById('nickname-input');
  const name = sanitizeNickname(input ? input.value : '');
  if (!name) {
    toast('昵称不能为空，请输入 1～12 个字符', 'warning');
    if (input) input.focus();
    return;
  }
  state.nickname = name;
  safeSet(localStorage, NICK_KEY, name);
  if (state.socket && state.connected) {
    // 下一次建房/加入会携带新昵称；这里不影响已经加入的房间
  }
  closeModal();
  updateTopbar();
  toast('昵称已更新', 'success', 2200);
}

function renderManualModal(force = false) {
  const root = document.getElementById('modal-root');
  if (!root) return;
  const modal = state.ui.modal;
  if (!modal) {
    clear(root);
    root.dataset.open = '0';
    root.dataset.sig = '';
    syncBodyModalClass();
    return;
  }
  const sig = modal.sig || modal.type || 'modal';
  if (!force && root.dataset.sig === sig && root.firstChild) return;
  clear(root);
  const closable = modal.closable !== false;
  let overlay;
  overlay = h('div', {
    class: 'modal-overlay',
    onClick: (event) => {
      if (event.target === overlay && closable) closeModal();
    },
  }, buildManualCard(modal));
  root.appendChild(overlay);
  root.dataset.open = '1';
  root.dataset.sig = sig;
  syncBodyModalClass();
  window.setTimeout(() => {
    const focusEl = root.querySelector('[data-autofocus]') || root.querySelector('button, input, select');
    if (focusEl) {
      try { focusEl.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  }, 30);
}

function buildManualCard(modal) {
  const closable = modal.closable !== false;
  const header = h('div', { class: 'modal-head' },
    h('div', { class: 'modal-title-wrap' },
      h('span', { class: 'modal-title-icon' }, icon(modal.icon || 'info', 20)),
      h('h2', { class: 'modal-title', text: modal.title || '' }),
    ),
    closable
      ? h('button', { class: 'modal-close', type: 'button', 'aria-label': '关闭', onClick: closeModal }, icon('x', 20))
      : null,
  );
  let body;
  let footer;

  if (modal.type === 'rules') {
    body = h('div', { class: 'modal-body rules-doc-wrap', html: RULES_HTML });
    footer = h('div', { class: 'modal-foot' },
      h('button', { class: 'btn btn-primary', type: 'button', 'data-autofocus': '', onClick: closeModal }, h('span', { text: '知道了' })),
    );
  } else if (modal.type === 'nickname') {
    const input = h('input', {
      class: 'text-input', id: 'nickname-input', type: 'text', maxlength: '12',
      autocomplete: 'nickname', spellcheck: 'false', placeholder: '输入昵称', value: state.nickname, 'aria-label': '昵称',
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        saveNicknameFromModal();
      }
    });
    body = h('div', { class: 'modal-body' },
      h('p', { class: 'modal-text', text: '昵称会显示在座位上，方便好友认出你。最多 12 个字符。' }),
      h('label', { class: 'field-label', for: 'nickname-input' }, h('span', { text: '我的昵称' })),
      input,
      h('p', { class: 'field-hint', text: '当前房间内不能修改昵称；新昵称会在下次创建或加入房间时生效。' }),
    );
    footer = h('div', { class: 'modal-foot' },
      h('button', { class: 'btn btn-ghost', type: 'button', onClick: closeModal }, h('span', { text: '取消' })),
      h('button', { class: 'btn btn-primary', type: 'button', onClick: saveNicknameFromModal }, icon('check', 16), h('span', { text: '保存昵称' })),
    );
  } else if (modal.type === 'confirm') {
    body = h('div', { class: 'modal-body' },
      h('p', { class: 'modal-text modal-text--prewrap', text: modal.message || '' }),
    );
    footer = h('div', { class: 'modal-foot' },
      h('button', {
        class: 'btn btn-ghost', type: 'button', dataset: modal.danger ? { autofocusCancel: '' } : {},
        ...(modal.danger ? { 'data-autofocus': '' } : {}),
        onClick: closeModal,
      }, h('span', { text: modal.cancelLabel || '取消' })),
      h('button', {
        class: `btn ${modal.danger ? 'btn-danger' : 'btn-primary'}`, type: 'button', ...(modal.danger ? {} : { 'data-autofocus': '' }),
        onClick: () => {
          if (typeof modal.onConfirm === 'function') modal.onConfirm();
          else closeModal();
        },
      }, h('span', { text: modal.confirmLabel || '确定' })),
    );
  } else if (modal.type === 'replaced') {
    body = h('div', { class: 'modal-body' },
      h('p', { class: 'modal-text', text: '你的牌桌身份正在另一个标签页或窗口中使用，本页面已停止连接，避免两个页面同时操作同一个座位。' }),
      h('p', { class: 'modal-text', text: '如果想继续使用本页，可以点下面的按钮刷新并接管；原来的页面会自动停用。' }),
    );
    footer = h('div', { class: 'modal-foot' },
      h('button', { class: 'btn btn-primary', type: 'button', 'data-autofocus': '', onClick: () => window.location.reload() }, icon('rotate', 16), h('span', { text: '刷新并继续使用本页' })),
    );
  } else if (modal.type === 'info') {
    body = h('div', { class: 'modal-body' },
      h('p', { class: 'modal-text modal-text--prewrap', text: modal.message || '' }),
    );
    footer = h('div', { class: 'modal-foot' },
      h('button', { class: 'btn btn-primary', type: 'button', 'data-autofocus': '', onClick: closeModal }, h('span', { text: modal.buttonLabel || '知道了' })),
    );
  } else {
    body = h('div', { class: 'modal-body' }, h('p', { class: 'modal-text', text: modal.message || '' }));
    footer = h('div', { class: 'modal-foot' },
      h('button', { class: 'btn btn-primary', type: 'button', 'data-autofocus': '', onClick: closeModal }, h('span', { text: '知道了' })),
    );
  }

  return h('div', {
    class: `modal-card modal-card--${modal.type || 'info'} ${modal.tone === 'warning' ? 'modal-card--warning' : ''}`,
    role: 'dialog', 'aria-modal': 'true', 'aria-label': modal.title || '提示',
  }, header, body, footer);
}

// ============================================================================
// 结算弹窗：「你赢了 / 你输了」、再来一局、退出
// ============================================================================

function renderResultModal(force = false) {
  const root = document.getElementById('result-root');
  if (!root) return;
  const room = state.room;
  let mode = null;
  let sig = '';
  if (room && room.lastResult && room.status === 'waiting' && !room.game) {
    const last = room.lastResult;
    const seat = room.you.seat;
    const entry = seat !== null ? seatInfo(room, seat) : null;
    const needsAck = seat !== null && entry && entry.ready === false;
    const spectatorShow = seat === null && state.ui.seenResultId !== last.id;
    if (needsAck) {
      mode = 'seated';
      sig = `res:${last.id}:seated:${room.you.isHost ? 'host' : 'guest'}:${state.ui.busy ? 'busy' : 'idle'}`;
    } else if (spectatorShow) {
      mode = 'spectator';
      sig = `res:${last.id}:spectator`;
    }
  }
  if (!mode) {
    if (root.dataset.open === '1' || root.firstChild) {
      clear(root);
      root.dataset.open = '0';
      root.dataset.sig = '';
      root.classList.remove('is-open');
      syncBodyModalClass();
    }
    return;
  }
  if (!force && root.dataset.sig === sig && root.firstChild) return;
  clear(root);
  root.dataset.open = '1';
  root.dataset.sig = sig;
  root.classList.add('is-open');
  const overlay = h('div', { class: 'result-overlay' }, buildResultModal(room, mode));
  root.appendChild(overlay);
  syncBodyModalClass();
}

function resultRankText(r) {
  if (r.doubleDown) return '双下 · 升 3 级';
  if (r.partnerPosition === 3) return '头游 + 三游 · 升 2 级';
  return '头游 + 末游 · 升 1 级';
}

function buildResultModal(room, mode) {
  const r = room.lastResult;
  const viewerSeat = room.you.seat;
  const isSeated = mode === 'seated';
  const won = isSeated && viewerSeat !== null && (viewerSeat % 2) === r.winnerTeam;
  const hostSeat = (room.seats.find((s) => s && s.isHost) || {}).seat;
  const title = isSeated ? (won ? '你赢了' : '你输了') : (r.winnerLabel + '获胜');
  const emblem = isSeated ? (won ? 'trophy' : 'spade') : 'trophy';
  const personalLine = isSeated
    ? (won ? '你和队友配合得很好，这一局拿下了！' : '这一局对手先走完了，下一局再把配合打回来。')
    : `${r.winnerLabel}拿下了这一局。`;

  const levels = [0, 1].map((team) => {
    const before = r.levelBefore.teamLevels[team];
    const after = r.levelsAfter[team];
    const gain = after - before;
    let gainLabel = '不变';
    if (team === r.winnerTeam) {
      if (r.passedA) gainLabel = '过 A';
      else if (gain > 0) gainLabel = `+${gain} 级`;
      else gainLabel = 'A 封顶';
    }
    return h('div', { class: `result-level ${teamClass(team)} ${team === r.winnerTeam ? 'is-winner' : ''}` },
      h('span', { class: 'result-level-team' }, h('i'), h('span', { text: teamName(team) })),
      h('div', { class: 'result-level-change' },
        h('b', { text: rankName(before) }),
        icon('arrowRight', 13),
        h('strong', { text: rankName(after) }),
      ),
      h('em', { class: 'result-level-gain', text: gainLabel }),
    );
  });

  const rows = r.ranking.map((item) => h('div', {
    class: `result-row ${item.seat === viewerSeat ? 'is-you' : ''} ${item.team === r.winnerTeam ? 'is-winner' : ''}`,
  },
    h('span', { class: `rank-medal rank-medal--${item.rank}` }, h('b', { text: item.rankLabel })),
    h('span', { class: `result-team-dot ${teamClass(item.team)}` }),
    h('span', { class: 'result-name' },
      h('span', { class: 'result-name-text', text: item.name }),
      item.seat === hostSeat ? h('em', { class: 'chip-mini chip-mini--gold', text: '房主' }) : null,
      item.seat === viewerSeat ? h('em', { class: 'chip-mini', text: '你' }) : null,
    ),
    h('span', { class: 'result-left', text: item.cardsLeft > 0 ? `剩 ${item.cardsLeft} 张` : '已出完' }),
  ));

  const nextText = r.passedA
    ? '打过 A，赢下整场！下一局双方回到 2，重新开始一场。'
    : `下一局打 ${rankName(r.nextLevelRank)}`;

  let footer;
  if (isSeated) {
    const exitLabel = room.you.isHost ? '退出并解散房间' : '退出';
    footer = h('div', { class: 'result-actions' },
      h('button', {
        class: 'btn btn-primary btn-lg result-rematch-btn', type: 'button', disabled: state.ui.busy,
        onClick: onRematchClick,
      }, icon('rotate', 18), h('span', { text: state.ui.busy ? '处理中…' : '再来一局' })),
      h('button', {
        class: `btn btn-lg ${room.you.isHost ? 'btn-danger-ghost' : 'btn-secondary'}`, type: 'button', disabled: state.ui.busy,
        onClick: onResultExitClick,
      }, icon('logout', 18), h('span', { text: exitLabel })),
    );
  } else {
    footer = h('div', { class: 'result-actions result-actions--single' },
      h('button', {
        class: 'btn btn-primary btn-lg', type: 'button',
        onClick: () => {
          state.ui.seenResultId = r.id;
          renderResultModal(true);
        },
      }, icon('check', 18), h('span', { text: '继续旁观' })),
    );
  }

  return h('div', {
    class: `result-card ${isSeated ? (won ? 'is-win' : 'is-lose') : 'is-spectator'} ${r.passedA ? 'is-passed-a' : ''}`,
    role: 'dialog', 'aria-modal': 'true', 'aria-label': '本局结算',
  },
    h('div', { class: 'result-glow', 'aria-hidden': 'true' }),
    h('div', { class: 'result-ribbon' }, icon('spark', 14), h('span', { text: `第 ${r.gameNumber} 局结算` }), icon('spark', 14)),
    h('div', { class: `result-emblem ${won ? 'is-win' : ''}` }, icon(emblem, 34)),
    h('h2', { class: 'result-title', text: title }),
    h('p', { class: 'result-personal', text: personalLine }),
    h('div', { class: 'result-summary' },
      h('span', { class: `team-pill ${teamClass(r.winnerTeam)}` }, h('i'), h('span', { text: r.winnerLabel })),
      h('span', { class: 'result-summary-text', text: resultRankText(r) }),
    ),
    r.passedA
      ? h('div', { class: 'result-passed' }, icon('spark', 16), h('span', { text: '打过 A，赢下整场！下一局双方回到 2 重新开始。' }))
      : null,
    h('div', { class: 'result-levels' }, levels),
    h('div', { class: 'result-next' }, icon('arrowRight', 14), h('span', { text: nextText })),
    h('div', { class: 'result-ranking' },
      h('div', { class: 'result-ranking-head' },
        h('span', { text: '本局名次' }),
        h('span', { text: '剩余手牌' }),
      ),
      rows,
    ),
    h('p', { class: 'result-hint' },
      h('span', {
        text: isSeated
          ? (room.you.isHost
            ? '你是房主：「再来一局」留在座位等待下一局；「退出并解散房间」会通知并解散整个房间。'
            : '「再来一局」留在座位等待下一局；「退出」离开座位，但仍留在房间旁观。')
          : '本局已结束。在座玩家需要选择「再来一局」或「退出」；全员准备后房主才能开始下一局。',
      }),
    ),
    footer,
  );
}

async function onRematchClick() {
  const room = state.room;
  const r = room && room.lastResult;
  if (!room || !r || state.ui.busy) return;
  state.ui.busy = true;
  state.ui.seenResultId = r.id;
  renderResultModal(true);
  const res = await emitAck('room:rematch');
  if (!res.ok) {
    state.ui.busy = false;
    failToast(res);
    renderResultModal(true);
  }
}

function onResultExitClick() {
  const room = state.room;
  const r = room && room.lastResult;
  if (!room || !r || state.ui.busy) return;
  if (room.you.isHost) {
    openConfirm({
      title: '退出并解散房间？',
      message: '你是房主，选择退出会立即解散房间并通知所有玩家。本局结算已经产生，但房间不会再保留。',
      confirmLabel: '退出并解散',
      cancelLabel: '再想想',
      danger: true,
      onConfirm: async () => {
        closeModal();
        state.ui.busy = true;
        state.ui.seenResultId = r.id;
        renderResultModal(true);
        const res = await emitAck('room:leave');
        if (!res.ok) {
          state.ui.busy = false;
          failToast(res);
          renderResultModal(true);
        }
      },
    });
    return;
  }
  state.ui.busy = true;
  state.ui.seenResultId = r.id;
  renderResultModal(true);
  (async () => {
    const res = await emitAck('room:leaveSeat');
    if (!res.ok) {
      state.ui.busy = false;
      failToast(res);
      renderResultModal(true);
    }
  })();
}

// ============================================================================
// 启动：加载配置、绑定静态事件、连接 Socket.IO、开始计时刷新
// ============================================================================

function bindStaticHandlers() {
  const brand = document.getElementById('brand-btn');
  if (brand) brand.addEventListener('click', handleBrandClick);
  const nick = document.getElementById('nick-btn');
  if (nick) nick.addEventListener('click', handleNickClick);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.ui.modal && state.ui.modal.closable !== false) {
      event.preventDefault();
      closeModal();
    }
  });
}

async function loadConfig() {
  try {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 3000);
    const res = await fetch('/api/config', { cache: 'no-store', signal: controller.signal });
    window.clearTimeout(timer);
    if (res.ok) {
      const cfg = await res.json();
      if (cfg && typeof cfg === 'object') {
        if (Number.isFinite(cfg.defaultTurnSeconds)) state.config.defaultTurnSeconds = cfg.defaultTurnSeconds;
        if (Array.isArray(cfg.turnSecondsOptions)) {
          state.config.turnSecondsOptions = cfg.turnSecondsOptions.filter((n) => Number.isFinite(n));
        }
        for (const key of ['minTurnSeconds', 'maxTurnSeconds', 'hostGraceSeconds', 'maxNameLength', 'roomCodeLength', 'maxMembers']) {
          if (Number.isFinite(cfg[key])) state.config[key] = cfg[key];
        }
      }
    }
  } catch {
    /* 使用内置默认配置 */
  }
  if (state.ui.lobbyTurnSeconds == null) state.ui.lobbyTurnSeconds = state.config.defaultTurnSeconds;
}

async function boot() {
  bindStaticHandlers();
  await loadConfig();
  if (initialInvite) {
    state.view = 'lobby';
    state.inviteCode = initialInvite;
    state.ui.lobbyCode = initialInvite;
  } else {
    state.view = 'home';
  }
  initSocket();
  renderApp();
  window.setInterval(updateTimers, 200);
}

boot();
