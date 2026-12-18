'use strict';

/**
 * 浏览器端到端自测（真实 Chromium/Edge 页面 + Socket.IO + 服务端）。
 * 运行：node tests/ui.test.js   或   npm run test:ui
 * 需要本机安装 Microsoft Edge 或 Chrome（可用 EDGE_PATH 指定可执行文件）。
 * 截图输出到 .dsh-tmp/ui-shots/。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { createGameServer, closeGameServer } = require('../server/app');
const { sleep } = require('./helpers');

const EDGE_PATH = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const SHOT_DIR = path.join(__dirname, '..', '.dsh-tmp', 'ui-shots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

const pageErrors = [];
const consoleErrors = [];
const log = (...args) => console.log('[ui]', ...args);

function watch(page, label) {
  page.on('pageerror', (err) => pageErrors.push(`[${label}] ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(`[${label}] ${msg.text()}`);
  });
  page.setDefaultTimeout(9000);
  page.setDefaultNavigationTimeout(20000);
}

async function shot(page, name, opts = {}) {
  await page.screenshot({ path: path.join(SHOT_DIR, name), ...opts });
}

async function waitOnline(page) {
  await page.waitForFunction(() => {
    const pill = document.querySelector('#conn-pill');
    return pill && pill.classList.contains('is-online');
  }, null, { timeout: 15000 });
}

async function setNickname(page, name) {
  await page.locator('#nick-btn').click();
  const input = page.locator('#nickname-input');
  await input.waitFor();
  await input.fill(name);
  await page.getByRole('button', { name: '保存昵称' }).click();
  await page.waitForFunction(() => !document.querySelector('#modal-root .modal-card'));
  await page.waitForFunction((n) => document.querySelector('#nick-name')?.textContent === n, name);
}

async function openHome(browser, baseUrl, name) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    locale: 'zh-CN',
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await context.newPage();
  watch(page, name);
  await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
  await waitOnline(page);
  await setNickname(page, name);
  return { context, page };
}

async function enterLobby(page) {
  await page.locator('#hero-enter-btn').click();
  await page.locator('.view-lobby').waitFor();
}

async function joinByCode(page, code) {
  await enterLobby(page);
  await page.locator('#join-code-input').fill(code.toLowerCase());
  await page.locator('#lobby-join-btn').click();
  await page.locator('.view-room .room-code').waitFor();
}

async function turnPage(pages, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    for (const p of pages) {
      if (await p.locator('.hand-mode-chip.is-play, .hand-mode-chip.is-return').count()) return p;
    }
    await sleep(40);
  }
  return null;
}

async function driveRound(pages) {
  const end = Date.now() + 120000;
  let actions = 0;
  while (Date.now() < end) {
    let finished = true;
    for (const p of pages) {
      if (!(await p.locator('#result-root .result-card').count())) {
        finished = false;
        break;
      }
    }
    if (finished) return actions;
    for (const p of pages) {
      const chip = p.locator('.hand-mode-chip.is-play, .hand-mode-chip.is-return');
      if (!(await chip.count())) continue;
      if (await p.locator('.hand-mode-chip.is-return').count()) {
        await p.locator('#hand-row .playing-card:not(.is-ineligible)').first().click({ position: { x: 8, y: 16 } });
        const btn = p.locator('[data-action="return-tribute"]:not([disabled])');
        await btn.waitFor({ timeout: 5000 });
        await btn.click();
      } else if (await p.locator('.table-center .top-play').count()) {
        const btn = p.locator('[data-action="pass"]:not([disabled])');
        await btn.waitFor({ timeout: 5000 });
        await btn.click();
      } else {
        await p.locator('#hand-row .playing-card').first().click({ position: { x: 8, y: 16 } });
        const btn = p.locator('[data-action="play"]:not([disabled])');
        await btn.waitFor({ timeout: 5000 });
        await btn.click();
      }
      actions += 1;
      await p.waitForFunction(() => {
        const chipEl = document.querySelector('.hand-mode-chip.is-play, .hand-mode-chip.is-return');
        return !chipEl || Boolean(document.querySelector('#result-root .result-card'));
      }, null, { timeout: 8000 });
      break;
    }
    await sleep(30);
  }
  throw new Error('driveRound timed out');
}

async function handleReturnPhase(pages) {
  const end = Date.now() + 20000;
  let handled = 0;
  while (Date.now() < end) {
    let acted = false;
    for (const p of pages) {
      if (!(await p.locator('.hand-mode-chip.is-return').count())) continue;
      await p.locator('#hand-row .playing-card:not(.is-ineligible)').first().click({ position: { x: 7, y: 15 } });
      const btn = p.locator('[data-action="return-tribute"]:not([disabled])');
      await btn.waitFor({ timeout: 5000 });
      await btn.click();
      handled += 1;
      await p.waitForFunction(() => !document.querySelector('.hand-mode-chip.is-return')
        || Boolean(document.querySelector('.hand-mode-chip.is-play'))
        || Boolean(document.querySelector('#result-root .result-card')), null, { timeout: 8000 });
      acted = true;
      break;
    }
    if (!acted) {
      await sleep(150);
      const chips = await Promise.all(pages.map((p) => p.locator('.hand-mode-chip.is-return').count()));
      if (chips.every((n) => n === 0)) return handled;
      continue;
    }
    await sleep(60);
  }
  throw new Error('handleReturnPhase timed out');
}

async function main() {
  const ctx = createGameServer({
    defaultTurnSeconds: 60,
    hostReconnectGraceMs: 2000,
    maxMembers: 10,
  });
  await new Promise((resolve) => ctx.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${ctx.server.address().port}`;
  log('test server:', baseUrl);

  const browser = await chromium.launch({
    executablePath: EDGE_PATH,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu'],
  });
  const opened = [];
  const ids = {};
  try {
    // ---------- 首页 + 昵称 + 创建房间 ----------
    const hostInfo = await openHome(browser, baseUrl, '房主甲');
    opened.push(hostInfo.context);
    const host = hostInfo.page;
    ids.host = hostInfo;
    assert.match(await host.locator('h1').innerText(), /把牌桌/);
    await shot(host, '01-home-desktop.png', { fullPage: true });
    await host.locator('#hero-enter-btn').click();
    await host.locator('.view-lobby').waitFor();
    await shot(host, '02-lobby.png');
    await host.locator('#create-turn-seconds').selectOption('60');
    await host.locator('#lobby-create-btn').click();
    await host.locator('.view-room .room-code').waitFor();
    const code = (await host.locator('#room-code-text').innerText()).trim();
    assert.match(code, /^[A-Z0-9]{4}$/);
    log('room code:', code);
    ids.host.code = code;

    // ---------- 复制邀请链接 ----------
    await host.locator('[data-action="copy"]').click();
    await host.locator('.toast--success', { hasText: '邀请链接已复制' }).waitFor();
    let clipboard = '';
    try {
      clipboard = await host.evaluate(() => navigator.clipboard.readText());
    } catch (err) {
      log('clipboard read skipped:', err.message.split('\n')[0]);
    }
    if (clipboard) assert.ok(clipboard.includes(`?room=${code}`), '剪贴板应包含邀请链接');

    // ---------- 规则弹窗 ----------
    await host.locator('[data-action="rules"]').click();
    await host.locator('#modal-root .modal-card--rules').waitFor();
    assert.ok((await host.locator('#modal-root .rules-doc').innerText()).includes('逢人配'));
    await host.keyboard.press('Escape');
    await host.waitForFunction(() => !document.querySelector('#modal-root .modal-card'));

    // ---------- 其他玩家通过房间号加入 ----------
    const bInfo = await openHome(browser, baseUrl, '玩家乙');
    opened.push(bInfo.context);
    ids.b = bInfo;
    await joinByCode(bInfo.page, code);
    const cInfo = await openHome(browser, baseUrl, '玩家丙');
    opened.push(cInfo.context);
    ids.c = cInfo;
    await joinByCode(cInfo.page, code);
    const dInfo = await openHome(browser, baseUrl, '玩家丁');
    opened.push(dInfo.context);
    ids.d = dInfo;
    await joinByCode(dInfo.page, code);

    // ---------- 旁观者通过邀请链接自动加入 ----------
    const eInfo = await openHome(browser, baseUrl, '旁观戊');
    opened.push(eInfo.context);
    ids.e = eInfo;
    const e = eInfo.page;
    await e.goto(`${baseUrl}/?room=${code}`, { waitUntil: 'domcontentloaded' });
    await e.locator('.view-room .room-code').waitFor({ timeout: 10000 });
    assert.equal((await e.locator('#room-code-text').innerText()).trim(), code);
    assert.ok(!(await e.url()).includes('?room='), '进入房间后应清掉邀请参数');
    log('invite link auto-join ok');

    const b = bInfo.page;
    const c = cInfo.page;
    const d = dInfo.page;

    // ---------- 选座：乙 1号、丙 2号、丁 3号、房主 4号 ----------
    for (const [p, seat] of [[b, 0], [c, 1], [d, 2], [host, 3]]) {
      await p.locator(`.seat-card[data-seat="${seat}"] [data-action="sit"]`).click();
      await p.locator(`.seat-card--occupied.is-you[data-seat="${seat}"]`).waitFor();
    }
    await host.locator('[data-action="start"]:not([disabled])').first().waitFor();
    assert.equal(await b.locator('[data-action="start"], [data-action="end-game"], [data-action="dissolve"]').count(), 0);
    await host.waitForFunction(() => document.querySelectorAll('.spectator-list .spectator-chip').length === 1);
    await host.screenshot({ path: path.join(SHOT_DIR, '03-room-full.png'), fullPage: true });
    log('seats filled, host start enabled');

    // ---------- 开局 ----------
    await host.locator('[data-action="start"]').first().click();
    const seated = [b, c, d, host];
    for (const p of seated) await p.locator('.playing-room .table-stage').waitFor({ timeout: 10000 });
    await e.locator('.playing-room .spectator-dock').waitFor({ timeout: 10000 });
    for (const p of seated) assert.equal(await p.locator('#hand-row .playing-card').count(), 27);
    assert.equal(await e.locator('.spectator-dock').count(), 1);
    assert.equal(await e.locator('#hand-row').count(), 0);
    await host.screenshot({ path: path.join(SHOT_DIR, '04-game-table.png'), fullPage: true });
    log('round 1 started');

    // ---------- 手机端：首页截图，然后作为旁观者中途加入 ----------
    const mobileContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 2,
      locale: 'zh-CN',
    });
    opened.push(mobileContext);
    const mobile = await mobileContext.newPage();
    watch(mobile, '手机旁观');
    ids.mobile = { page: mobile };
    await mobile.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await waitOnline(mobile);
    await setNickname(mobile, '手机旁观');
    await mobile.screenshot({ path: path.join(SHOT_DIR, '10-mobile-home.png'), fullPage: true });
    await mobile.goto(`${baseUrl}/?room=${code}`, { waitUntil: 'domcontentloaded' });
    await mobile.locator('.view-room .playing-room .table-stage').waitFor({ timeout: 10000 });
    await mobile.locator('.spectator-dock').waitFor();
    await mobile.screenshot({ path: path.join(SHOT_DIR, '11-mobile-spectator.png'), fullPage: true });
    log('mobile spectator joined mid-game');

    // ---------- 倒计时显示与选牌高亮、牌型提示、首次出牌 ----------
    const leader = await turnPage(seated, 10000);
    assert.ok(leader, '应能找到一个轮到操作的页面');
    assert.equal(await leader.locator('.hand-mode-chip.is-play').count(), 1);
    await leader.locator('.action-timer:not(.is-hidden)').waitFor();
    const t1 = Number(await leader.locator('.action-timer [data-timer-value]').innerText());
    await leader.waitForTimeout(1300);
    const t2 = Number(await leader.locator('.action-timer [data-timer-value]').innerText());
    assert.ok(t1 > 0 && t2 <= t1 && t2 >= t1 - 3, `倒计时应递减: ${t1} -> ${t2}`);
    await leader.locator('#hand-row .playing-card').first().click({ position: { x: 8, y: 16 } });
    await leader.locator('.pattern-bar--ok .pattern-read-name').waitFor({ timeout: 6000 });
    assert.equal(await leader.locator('#hand-row .playing-card.is-selected').count(), 1);
    await leader.screenshot({ path: path.join(SHOT_DIR, '05-game-selected.png'), fullPage: true });
    await leader.locator('[data-action="play"]:not([disabled])').click();
    await leader.waitForFunction(() => !document.querySelector('.hand-mode-chip.is-play'));
    log('card selection, preview and first play ok');

    // ---------- 用真实点击打完整局 ----------
    const actions = await driveRound(seated);
    log('round 1 finished through UI, actions:', actions);
    for (const p of seated) await p.locator('#result-root .result-card').waitFor({ timeout: 10000 });
    await e.locator('#result-root .result-card').waitFor({ timeout: 10000 });
    await mobile.locator('#result-root .result-card').waitFor({ timeout: 10000 });
    const titles = [];
    for (const p of seated) titles.push((await p.locator('#result-root .result-title').innerText()).trim());
    assert.equal(titles.filter((t) => t === '你赢了').length, 2, `应恰好两人显示你赢了: ${titles}`);
    assert.equal(titles.filter((t) => t === '你输了').length, 2, `应恰好两人显示你输了: ${titles}`);
    const spectatorTitle = (await e.locator('#result-root .result-title').innerText()).trim();
    assert.match(spectatorTitle, /获胜$/);
    assert.equal(await e.locator('#result-root .result-actions .btn').count(), 1);
    log('result titles:', titles.join(' / '), '| spectator:', spectatorTitle);
    const winnerPage = seated[titles.indexOf('你赢了')];
    const loserPage = seated[titles.indexOf('你输了')];
    await shot(winnerPage, '06-result-win.png');
    await shot(loserPage, '07-result-lose.png');
    await shot(e, '08-result-spectator.png');
    await mobile.screenshot({ path: path.join(SHOT_DIR, '12-mobile-result.png') });

    // ---------- 再来一局 / 退出（留在房间旁观）/ 补位 ----------
    await b.getByRole('button', { name: '再来一局' }).click();
    await b.waitForFunction(() => !document.querySelector('#result-root .result-card'));
    await b.locator('.waiting-room').waitFor();
    await d.getByRole('button', { name: '再来一局' }).click();
    await d.waitForFunction(() => !document.querySelector('#result-root .result-card'));

    assert.notEqual(c, host);
    await c.locator('#result-root .result-actions .btn-secondary').click();
    await c.waitForFunction(() => !document.querySelector('#result-root .result-card'));
    await c.locator('.waiting-room').waitFor();
    await c.waitForFunction(() => !document.querySelector('.seat-card--occupied.is-you'));
    assert.equal((await c.locator('.room-controls [data-action="leave-room"]').count()), 1, '丙退出座位后留在房间旁观');
    log('non-host exit keeps player in room as spectator');

    await e.getByRole('button', { name: '继续旁观' }).click();
    await e.waitForFunction(() => !document.querySelector('#result-root .result-card'));
    // 手机端旁观者关闭结算弹窗后补位，顺带验证手机尺寸下的手牌/出牌界面
    await mobile.getByRole('button', { name: '继续旁观' }).click();
    await mobile.waitForFunction(() => !document.querySelector('#result-root .result-card'));
    await mobile.locator('.seat-card[data-seat="1"] [data-action="sit"]').click();
    await mobile.locator('.seat-card--occupied.is-you[data-seat="1"]').waitFor();
    await e.waitForFunction(() => {
      const cards = Array.from(document.querySelectorAll('.seat-card'));
      return cards.some((c) => c.dataset.seat === '1' && c.textContent.includes('手机旁观'));
    });

    await host.getByRole('button', { name: '再来一局' }).click();
    await host.waitForFunction(() => !document.querySelector('#result-root .result-card'));
    await host.locator('[data-action="start"]:not([disabled])').first().waitFor();
    await host.locator('[data-action="start"]').first().click();
    const seated2 = [b, mobile, d, host];
    for (const p of seated2) await p.locator('.playing-room .table-stage').waitFor({ timeout: 10000 });
    await c.locator('.playing-room .spectator-dock').waitFor({ timeout: 10000 });
    await e.locator('.playing-room .spectator-dock').waitFor({ timeout: 10000 });
    assert.match(await host.locator('.center-info').innerText(), /第 2 局/);
    await host.screenshot({ path: path.join(SHOT_DIR, '09-game-round2.png'), fullPage: true });
    if (await host.locator('.tribute-box').count()) {
      log('round 2 started with tribute phase; handling return-tribute via UI');
      const handled = await handleReturnPhase(seated2);
      log('return-tribute handled:', handled);
      await mobile.screenshot({ path: path.join(SHOT_DIR, '13-mobile-player-round2.png'), fullPage: true });
      await host.screenshot({ path: path.join(SHOT_DIR, '14-game-round2-after-tribute.png'), fullPage: true });
    } else {
      log('round 2 started (anti-tribute)');
      await mobile.screenshot({ path: path.join(SHOT_DIR, '13-mobile-player-round2.png'), fullPage: true });
    }

    // ---------- 房主结束本局（二次确认） ----------
    await host.locator('[data-action="end-game"]').first().click();
    await host.locator('#modal-root .modal-card--confirm').waitFor();
    assert.match(await host.locator('#modal-root .modal-card--confirm').innerText(), /结束当前对局/);
    await host.locator('#modal-root .modal-card--confirm .btn-danger').click();
    for (const p of [b, mobile, d, host, c, e]) await p.locator('.waiting-room').waitFor({ timeout: 10000 });
    for (const p of [b, mobile, d, host, c, e]) assert.equal(await p.locator('#result-root .result-card').count(), 0);
    await host.locator('[data-action="start"]:not([disabled])').first().waitFor();
    log('host ended round 2 and returned to waiting room');

    // ---------- 房主结束后可直接重开；之后解散房间并通知所有人 ----------
    await host.locator('[data-action="start"]').first().click();
    for (const p of seated2) await p.locator('.playing-room .table-stage').waitFor({ timeout: 10000 });
    await host.locator('[data-action="dissolve"]').first().click();
    await host.locator('#modal-root .modal-card--confirm').waitFor();
    await host.locator('#modal-root .modal-card--confirm .btn-danger').click();
    for (const p of [b, c, d, e, host, mobile]) {
      await p.locator('#modal-root .modal-card--info').waitFor({ timeout: 10000 });
      const text = await p.locator('#modal-root .modal-card--info').innerText();
      assert.ok(text.includes('房间已解散') && text.includes('房主'), `${p === host ? 'host' : 'other'} 应收到解散通知`);
    }
    await host.getByRole('button', { name: '返回大厅' }).click();
    await host.locator('.view-lobby').waitFor();
    await b.getByRole('button', { name: '返回大厅' }).click();
    await b.locator('.view-lobby').waitFor();
    log('host dissolve notified all pages and returned to lobby');

    assert.deepEqual(pageErrors, [], `页面运行错误:\n${pageErrors.join('\n')}`);
    if (consoleErrors.length) log('console errors (non-fatal):', consoleErrors);
    log('ALL UI CHECKS PASSED');
  } catch (err) {
    for (const [key, info] of Object.entries(ids)) {
      try {
        await info.page.screenshot({ path: path.join(SHOT_DIR, `failure-${key}.png`), fullPage: true });
      } catch { /* ignore */ }
    }
    console.error('[ui] FAILED:', err && err.stack ? err.stack : err);
    console.error('[ui] page errors:', pageErrors);
    console.error('[ui] console errors:', consoleErrors);
    process.exitCode = 1;
  } finally {
    await browser.close().catch(() => {});
    await closeGameServer(ctx).catch(() => {});
  }
}

main();
