// ==UserScript==
// @name         1 in 100 Billion · 连抽助手
// @namespace    https://100bcards.com/
// @version      1.3.0
// @description  批量开包（连抽 N 包）、极速模式（跳过抽卡演出）、出货统计、抽到 SSR/UR 自动暂停并放慢演出、市场自动领取 / 强行领取（无视冷却）；可收起/展开、可拖动、支持手机浏览器
// @match        https://100bcards.com/*
// @match        https://www.100bcards.com/*
// @updateURL    https://raw.githubusercontent.com/eleost04/100b-auto-draw/main/100b-auto-draw.user.js
// @downloadURL  https://raw.githubusercontent.com/eleost04/100b-auto-draw/main/100b-auto-draw.user.js
// @supportURL   https://github.com/eleost04/100b-auto-draw
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  /* ------------------------------------------------------------------ *
   * 站点事实（读自 index.html，非猜测）
   *  - 整个游戏逻辑包在一个 IIFE 里，内部函数无法从外部调用
   *  - 存档键：'human-archive-pixel-2'
   *  - save 结构：{ draws, packs:{key:count}, currentPack, keys, ... }
   *  - 开包流程：#pouch.click() -> 撕裂动画 -> finishPack -> #resultView
   *  - 下一张/下一包：#againButton.click() -> advanceResult -> 回主页
   *  - 演出时长由 REVEAL_DONE=[650,1250,2600,4700,7000] 控制
   *  - renderPerson 里 reveal = animate && !quick && !motion.matches
   *    => 只要 matchMedia('(prefers-reduced-motion: reduce)').matches 为 true，
   *       撕裂 240ms、飞包 45ms、抽卡演出整段跳过、翻页动画跳过
   * ------------------------------------------------------------------ */

  const STORE_KEY = 'human-archive-pixel-2';
  const UISTORE = 'hb-ui-v1';
  const TIERS = ['N', 'R', 'SR', 'SSR', 'UR'];

  /* ---------------------------- 1. 运行时钩子 ---------------------------- */

  let fastMode = true;

  const nativeMatchMedia = window.matchMedia;
  window.matchMedia = function (query) {
    const mql = nativeMatchMedia.call(window, query);
    if (!/prefers-reduced-motion/i.test(String(query))) return mql;
    try {
      Object.defineProperty(mql, 'matches', {
        configurable: true,
        get() { return fastMode; }
      });
      return mql;
    } catch (e) {
      // 极少数环境不允许在实例上覆盖 getter
      return {
        matches: fastMode,
        media: String(query),
        onchange: null,
        addEventListener() {}, removeEventListener() {},
        addListener() {}, removeListener() {},
        dispatchEvent() { return false; }
      };
    }
  };

  // 抓住游戏内存里的 save 对象：storeSave() 会 JSON.stringify(save)
  const nativeStringify = JSON.stringify;
  JSON.stringify = function (value, replacer, space) {
    try {
      if (value && typeof value === 'object' && !Array.isArray(value) &&
          'draws' in value && 'packs' in value && 'keys' in value && 'drama' in value) {
        window.__hb_save = value; // 活引用，游戏每次改动都能立刻看到
      }
    } catch (e) {}
    return nativeStringify.call(JSON, value, replacer, space);
  };

  function readSave() {
    if (window.__hb_save) return window.__hb_save;
    try { return JSON.parse(localStorage.getItem(STORE_KEY) || 'null'); }
    catch (e) { return null; }
  }

  const packCards = (key) => Number(String(key || 'base:1').split(':')[1]) || 1;
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /* ------------------------------ 2. 状态机 ------------------------------ */

  const state = {
    running: false,
    target: 10,
    done: 0,
    baseline: 0,
    stats: { N: 0, R: 0, SR: 0, SSR: 0, UR: 0 },
    log: [],
    lastSig: '',
    lastAction: 0,
    soundWasOn: false,
    statusText: '就绪',
    slowRestore: false,
    slowTimer: 0,
    timer: 0
  };

  // 市场：0=空闲 1=已打开待领 2=已领待返回
  const mkt = { step: 0, at: 0, claimed: 0, lastAuto: 0, timer: 0, forced: 0 };
  const SHELF_MS = 15 * 60 * 1000; // 货架 15 分钟一换
  const BASE_MS = 5 * 60 * 1000;   // 基础包 5 分钟一次
  const MARKET_FREE = 'goldFamous:1'; // 市场金包（等级解锁位）

  let ui = null;

  /* ------------------------------- 3. 面板 ------------------------------- */

  function loadUIPref() {
    try { return JSON.parse(localStorage.getItem(UISTORE) || '{}') || {}; }
    catch (e) { return {}; }
  }
  function saveUIPref(patch) {
    try { localStorage.setItem(UISTORE, JSON.stringify(Object.assign(loadUIPref(), patch))); }
    catch (e) {}
  }

  const CSS = `
  #hb-panel{position:fixed;right:14px;bottom:calc(14px + env(safe-area-inset-bottom,0px));z-index:2147483000;
    width:252px;max-width:calc(100vw - 28px);box-sizing:border-box;
    font:12px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans SC","PingFang SC",sans-serif;
    color:#e9e7f6;background:rgba(18,16,30,.94);border:1px solid #3b3566;border-radius:14px;
    box-shadow:0 12px 40px rgba(0,0,0,.55);backdrop-filter:blur(10px);overflow:hidden;
    -webkit-user-select:none;user-select:none;touch-action:manipulation;
    -webkit-tap-highlight-color:transparent}
  #hb-panel *{box-sizing:border-box}
  #hb-panel.hb-min{width:auto;max-width:calc(100vw - 28px);border-radius:999px}
  #hb-panel.hb-min .hb-body{display:none}
  #hb-panel.hb-min header{border-bottom:0;padding-right:8px}

  #hb-panel header{display:flex;align-items:center;gap:7px;height:38px;padding:0 8px 0 11px;
    cursor:pointer;touch-action:none;-webkit-user-drag:none;
    background:linear-gradient(180deg,#241f42,#1a1730);border-bottom:1px solid #332d5a}
  #hb-panel header b{font-size:12.5px;letter-spacing:.06em;color:#cfc6ff;flex:1;white-space:nowrap}
  #hb-state{font-size:11px;color:#8f89b5;font-weight:400;white-space:nowrap;max-width:112px;
    overflow:hidden;text-overflow:ellipsis}
  #hb-panel .hb-dot{width:7px;height:7px;border-radius:50%;background:#4a4470;flex:0 0 auto}
  #hb-panel.run .hb-dot{background:#7cf5a0;animation:hb-pulse 1.4s ease-out infinite}
  @keyframes hb-pulse{0%{box-shadow:0 0 0 0 rgba(124,245,160,.65)}70%{box-shadow:0 0 0 7px rgba(124,245,160,0)}100%{box-shadow:0 0 0 0 rgba(124,245,160,0)}}
  #hb-toggle{flex:0 0 auto;width:30px;height:30px;display:flex;align-items:center;justify-content:center;
    border:0;border-radius:8px;background:transparent;color:#9a92c8;cursor:pointer;
    font-size:13px;line-height:1;transition:transform .18s ease,background .15s}
  #hb-toggle:hover{background:#2c2650;color:#d8d2ff}
  #hb-panel.hb-min #hb-toggle{transform:rotate(-90deg)}

  #hb-panel .hb-body{padding:10px 12px 12px;max-height:min(72vh,560px);overflow:auto;
    -webkit-overflow-scrolling:touch}
  #hb-panel .hb-row{display:flex;align-items:center;gap:8px;margin-bottom:8px}
  #hb-panel .hb-row>label{display:flex;align-items:center;gap:6px;color:#b9b3d8;cursor:pointer;flex:1;
    min-height:26px}
  #hb-panel .hb-lab{color:#b9b3d8;flex:0 0 auto}

  #hb-panel .hb-stepper{display:flex;align-items:center;gap:6px;margin-left:auto}
  #hb-panel .hb-stepper button{width:30px;height:30px;border:1px solid #3b3566;background:#1d1934;
    color:#cfc6ff;border-radius:8px;font-size:16px;line-height:1;cursor:pointer;padding:0}
  #hb-panel .hb-stepper button:active{background:#2c2650}
  #hb-panel input[type=number]{width:62px;height:30px;background:#0e0c1a;border:1px solid #3b3566;
    color:#fff;border-radius:8px;padding:0 4px;font-size:12px;text-align:center;outline:none;
    -moz-appearance:textfield}
  #hb-panel input[type=number]::-webkit-outer-spin-button,
  #hb-panel input[type=number]::-webkit-inner-spin-button{-webkit-appearance:none;margin:0}
  #hb-panel input[type=number]:focus{border-color:#7a6bff}
  #hb-panel input[type=checkbox]{accent-color:#7a6bff;margin:0;width:15px;height:15px}

  #hb-panel .hb-chips{display:flex;gap:6px;margin:0 0 8px}
  #hb-panel .hb-chip{flex:1;height:26px;border:1px solid #302a52;background:#171430;color:#a99ee0;
    border-radius:7px;font-size:11px;cursor:pointer;padding:0}
  #hb-panel .hb-chip:active{background:#2c2650;color:#e9e7f6}

  #hb-run{width:100%;height:34px;margin:2px 0 9px;border:0;border-radius:9px;cursor:pointer;
    font-size:12.5px;font-weight:700;letter-spacing:.08em;color:#120e26;
    background:linear-gradient(180deg,#c9bcff,#8f7bff)}
  #hb-run.on{background:linear-gradient(180deg,#ff9b9b,#e85d5d);color:#2a0b0b}
  #hb-run:active{filter:brightness(1.12)}
  #hb-meta{color:#8f89b5;font-size:11px;margin-bottom:6px}
  #hb-stats{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:7px}
  #hb-stats span{padding:1px 6px;border-radius:6px;background:#1d1934;border:1px solid #302a52;font-size:11px}
  #hb-stats .UR{color:#ffd76b;border-color:#6b5417}
  #hb-stats .SSR{color:#ffb26b;border-color:#6b4217}
  #hb-stats .SR{color:#c79bff;border-color:#4a3270}
  #hb-stats .R{color:#7fd4ff;border-color:#24506b}
  #hb-log{list-style:none;margin:0;padding:0;max-height:132px;overflow:auto;-webkit-overflow-scrolling:touch}
  #hb-log li{display:flex;gap:6px;padding:2px 0;border-bottom:1px dashed #262045;font-size:11.5px;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  #hb-log li b{flex:0 0 30px;text-align:center;border-radius:4px;background:#221d3d;font-size:10px;
    line-height:16px;color:#a99ee0}
  #hb-log li.UR b{background:#5a4310;color:#ffd76b}
  #hb-log li.SSR b{background:#5a3310;color:#ffb26b}
  #hb-log li.SR b{background:#3a2a5c;color:#c79bff}
  #hb-log li.R b{background:#153449;color:#7fd4ff}
  #hb-log:empty::after{content:"还没有记录";color:#5d5880;font-size:11px}

  #hb-panel .hb-sub{display:flex;gap:6px;align-items:center;margin:2px 0 8px}
  #hb-panel .hb-btn2{flex:1;height:28px;border:1px solid #3b3566;background:#1d1934;color:#cfc6ff;
    border-radius:8px;font-size:11.5px;cursor:pointer;padding:0}
  #hb-panel .hb-btn2:active{background:#2c2650}
  #hb-panel .hb-btn2.hb-warn{color:#ffcf7a;border-color:#5a4526;background:#2a2118}
  #hb-panel .hb-btn2.hb-warn:active{background:#3a2d1f}
  #hb-market-line{color:#7d77a4;font-size:10.5px;margin:-4px 0 8px;letter-spacing:.02em}
  #hb-market-line b{color:#b9b3d8;font-weight:600}
  #hb-panel .hb-sep{height:1px;background:#2a2450;margin:9px 0 9px}

  /* 手机：加大可点区域、输入框 16px 防 iOS 聚焦自动放大 */
  @media (max-width:760px), (pointer:coarse){
    #hb-panel{right:10px;bottom:calc(10px + env(safe-area-inset-bottom,0px));
      width:min(260px,calc(100vw - 20px));max-width:calc(100vw - 20px);font-size:13px}
    #hb-panel header{height:44px}
    #hb-panel header b{font-size:13.5px}
    #hb-toggle{width:38px;height:38px;font-size:15px}
    #hb-state{font-size:11.5px;max-width:118px}
    #hb-panel .hb-body{padding:11px 12px 14px;max-height:min(64vh,520px)}
    #hb-panel .hb-row{margin-bottom:9px}
    #hb-panel .hb-row>label{min-height:34px}
    #hb-panel input[type=number]{width:74px;height:36px;font-size:16px}
    #hb-panel .hb-stepper button{width:38px;height:36px;font-size:19px}
    #hb-panel input[type=checkbox]{width:18px;height:18px}
    #hb-panel .hb-chip{height:32px;font-size:12px}
    #hb-run{height:42px;font-size:13.5px}
    #hb-panel .hb-btn2{height:36px;font-size:12.5px}
    #hb-market-line{font-size:11.5px}
    #hb-stats span{font-size:11.5px;padding:2px 7px}
    #hb-log li{font-size:12px;padding:3px 0}
  }
  `;

  function buildPanel() {
    if (!document.body) { setTimeout(buildPanel, 60); return; }
    if (document.getElementById('hb-panel')) return;

    const style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);

    const panel = document.createElement('div');
    panel.id = 'hb-panel';
    panel.innerHTML = `
      <header id="hb-head">
        <span class="hb-dot"></span>
        <b>连抽助手</b>
        <span id="hb-state">就绪</span>
        <button id="hb-toggle" type="button" aria-label="收起 / 展开" title="收起 / 展开">▾</button>
      </header>
      <div class="hb-body">
        <div class="hb-row">
          <span class="hb-lab">连抽包数</span>
          <div class="hb-stepper">
            <button id="hb-minus" type="button" aria-label="减一">−</button>
            <input id="hb-count" type="number" inputmode="numeric" pattern="[0-9]*"
                   enterkeyhint="done" min="1" max="999" step="1" value="10">
            <button id="hb-plus" type="button" aria-label="加一">+</button>
          </div>
        </div>
        <div class="hb-chips">
          <button class="hb-chip" type="button" data-n="5">5 包</button>
          <button class="hb-chip" type="button" data-n="10">10 包</button>
          <button class="hb-chip" type="button" data-n="all">全部</button>
        </div>
        <div class="hb-row"><label><input id="hb-fast" type="checkbox" checked> 极速（跳过抽卡演出）</label></div>
        <div class="hb-row"><label><input id="hb-mute" type="checkbox" checked> 连抽时静音</label></div>
        <div class="hb-row"><label><input id="hb-rare" type="checkbox" checked> 抽到 SSR/UR 暂停并放慢</label></div>
        <button id="hb-run" type="button">开始连抽</button>
        <div id="hb-meta">—</div>
        <div id="hb-stats"></div>
        <ol id="hb-log"></ol>
        <div class="hb-sep"></div>
        <div class="hb-row"><label><input id="hb-auto-mkt" type="checkbox" checked> 自动领市场（含货架刷新）</label></div>
        <div class="hb-sub"><button id="hb-mkt" class="hb-btn2" type="button">立即领取</button><button id="hb-force" class="hb-btn2 hb-warn" type="button">强行领取</button></div>
        <div id="hb-market-line">货架 —</div>
      </div>`;
    // 挂在 <html> 下而不是 <body> 下：游戏的翻译器只从 document.body 开始遍历
    // （trNode(document.body)），放在 body 外面就不会被它把中文词替换成英文。
    document.documentElement.appendChild(panel);

    ui = {
      panel,
      head: panel.querySelector('#hb-head'),
      toggle: panel.querySelector('#hb-toggle'),
      state: panel.querySelector('#hb-state'),
      count: panel.querySelector('#hb-count'),
      fast: panel.querySelector('#hb-fast'),
      mute: panel.querySelector('#hb-mute'),
      stopRare: panel.querySelector('#hb-rare'),
      autoMkt: panel.querySelector('#hb-auto-mkt'),
      mktBtn: panel.querySelector('#hb-mkt'),
      force: panel.querySelector('#hb-force'),
      mktLine: panel.querySelector('#hb-market-line'),
      run: panel.querySelector('#hb-run'),
      meta: panel.querySelector('#hb-meta'),
      stats: panel.querySelector('#hb-stats'),
      log: panel.querySelector('#hb-log')
    };

    // 不让面板里的操作漏给游戏（游戏在 window/document 上有指针监听）
    ['pointerdown', 'pointerup', 'pointermove', 'click', 'dblclick',
     'touchstart', 'touchmove', 'touchend', 'keydown', 'keyup', 'keypress', 'input', 'change']
      .forEach((type) => panel.addEventListener(type, (e) => e.stopPropagation()));

    /* ---------- 收起 / 展开 ---------- */
    const pref = loadUIPref();
    const startMin = typeof pref.min === 'boolean' ? pref.min : window.innerWidth < 720;
    panel.classList.toggle('hb-min', startMin);

    function setMin(min) {
      panel.classList.toggle('hb-min', min);
      saveUIPref({ min });
    }

    /* ---------- 拖动（手机上没有 Alt 键，靠拖到不挡按钮的位置） ---------- */
    let drag = null;
    let suppressClick = false;

    function clampPos(x, y) {
      const r = panel.getBoundingClientRect();
      const maxX = Math.max(4, window.innerWidth - r.width - 4);
      const maxY = Math.max(4, window.innerHeight - r.height - 4);
      return { x: Math.min(Math.max(4, x), maxX), y: Math.min(Math.max(4, y), maxY) };
    }
    function place(x, y) {
      const p = clampPos(x, y);
      panel.style.left = p.x + 'px';
      panel.style.top = p.y + 'px';
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
    }

    if (Number.isFinite(pref.left) && Number.isFinite(pref.top)) place(pref.left, pref.top);

    ui.head.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const r = panel.getBoundingClientRect();
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, ox: r.left, oy: r.top, moved: false };
      try { ui.head.setPointerCapture(e.pointerId); } catch (err) {}
    });

    ui.head.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 6) return;
      if (!drag.moved) {
        drag.moved = true;
        panel.style.left = drag.ox + 'px';
        panel.style.top = drag.oy + 'px';
        panel.style.right = 'auto';
        panel.style.bottom = 'auto';
      }
      place(drag.ox + dx, drag.oy + dy);
    });

    function endDrag(e) {
      if (!drag || (e && e.pointerId !== drag.id)) return;
      if (drag.moved) {
        const r = panel.getBoundingClientRect();
        saveUIPref({ left: Math.round(r.left), top: Math.round(r.top) });
        suppressClick = true;
        setTimeout(() => { suppressClick = false; }, 60);
      }
      drag = null;
      try { ui.head.releasePointerCapture(e ? e.pointerId : 0); } catch (err) {}
    }
    ui.head.addEventListener('pointerup', endDrag);
    ui.head.addEventListener('pointercancel', endDrag);

    // 点标题栏（或箭头按钮）收起/展开；刚拖完的那一下不算点击
    ui.head.addEventListener('click', () => {
      if (suppressClick) return;
      setMin(!panel.classList.contains('hb-min'));
    });

    // 窗口尺寸变化后，把拖出去的面板拉回可视区
    window.addEventListener('resize', () => {
      if (!panel.style.left) return;
      const r = panel.getBoundingClientRect();
      place(r.left, r.top);
    });

    /* ---------- 控件 ---------- */
    const bump = (delta) => {
      const v = parseInt(ui.count.value, 10) || 0;
      ui.count.value = String(Math.max(1, Math.min(999, v + delta)));
    };
    panel.querySelector('#hb-minus').addEventListener('click', () => bump(-1));
    panel.querySelector('#hb-plus').addEventListener('click', () => bump(+1));

    panel.querySelectorAll('.hb-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        const n = chip.dataset.n;
        if (n === 'all') {
          const save = readSave();
          const left = save && save.packs ? (save.packs[save.currentPack] || 0) : 0;
          ui.count.value = String(Math.max(1, Math.min(999, left || 1)));
        } else {
          ui.count.value = n;
        }
      });
    });

    ui.count.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); ui.count.blur(); }
    });

    ui.fast.addEventListener('change', () => { fastMode = ui.fast.checked; });
    ui.run.addEventListener('click', () => (state.running ? stop('手动停止') : start()));

    ui.mktBtn.addEventListener('click', () => startClaim(true));
    ui.force.addEventListener('click', () => forceClaim());
    ui.autoMkt.addEventListener('change', () => {
      if (ui.autoMkt.checked) mkt.lastAuto = 0;
      renderMarketLine();
    });

    watchRare();
    mkt.lastAuto = Date.now(); // 刚打开页面先别抢屏，20s 后再自动领
    clearInterval(mkt.timer);
    mkt.timer = setInterval(marketPulse, 1000);
    marketPulse();

    // Alt+B 快捷开关（桌面）
    window.addEventListener('keydown', (e) => {
      if (e.altKey && (e.key === 'b' || e.key === 'B')) {
        e.preventDefault();
        state.running ? stop('手动停止') : start();
      }
    }, true);

    render();
  }

  /* ------------------------------ 4. 渲染 ------------------------------ */

  function label() {
    return state.running ? `${state.statusText} ${state.done}/${state.target}` : state.statusText;
  }

  function render() {
    if (!ui) return;
    ui.run.textContent = state.running ? '停止' : '开始连抽';
    ui.run.classList.toggle('on', state.running);
    ui.panel.classList.toggle('run', state.running);
    ui.state.textContent = label();

    const save = readSave();
    if (save) {
      const left = save.packs ? (save.packs[save.currentPack] || 0) : 0;
      const cur = save.currentPack || 'base:1';
      ui.meta.textContent =
        `已抽 ${state.done} / ${state.target} 包 · 余 ${left} 包 · ${cur}（${packCards(cur)} 张/包）`;
    } else {
      ui.meta.textContent = `已抽 ${state.done} / ${state.target} 包`;
    }

    ui.stats.innerHTML = TIERS
      .map((t) => `<span class="${t}">${t} ${state.stats[t] || 0}</span>`)
      .join('');

    ui.log.innerHTML = state.log.slice(0, 12)
      .map((x) => `<li class="${x.tier}"><b>${x.tier}</b><span>${esc(x.name)}</span></li>`)
      .join('');
  }

  function setState(text) {
    state.statusText = text;
    if (ui) ui.state.textContent = label();
  }

  /* ---------------------------- 5. 连抽主循环 ---------------------------- */

  function start() {
    if (!ui) return;
    const save = readSave();
    state.target = Math.max(1, Math.min(999, parseInt(ui.count.value, 10) || 10));
    state.baseline = save && Number.isFinite(save.draws) ? save.draws : 0;
    state.done = 0;
    state.lastSig = '';
    state.lastAction = 0;
    state.stats = { N: 0, R: 0, SR: 0, SSR: 0, UR: 0 };
    state.log = [];
    fastMode = ui.fast.checked;
    state.running = true;

    // 不在主页就先回主页
    if ((document.body.dataset.screen || 'home') !== 'home') {
      const home = document.getElementById('homeButton');
      if (home) home.click();
    }

    // 静音：走官方按钮，结束时原样还原
    if (ui.mute.checked && save && save.sound) {
      const btn = document.getElementById('soundButton');
      if (btn) { btn.click(); state.soundWasOn = true; }
    }

    setState('连抽中…');
    render();

    clearInterval(state.timer);
    state.timer = setInterval(tick, 90);
    tick();
  }

  function stop(reason) {
    state.running = false;
    clearInterval(state.timer);
    state.timer = 0;

    // 还原静音
    if (state.soundWasOn) {
      const save = readSave();
      if (save && save.sound === false) {
        const btn = document.getElementById('soundButton');
        if (btn) btn.click();
      }
      state.soundWasOn = false;
    }

    setState(reason || '已停止');
    render();
  }

  function tick() {
    if (!state.running || !document.body) return;
    const now = performance.now();
    if (now - state.lastAction < 80) return; // 防抖，别把点击糊成一团

    // 进度以游戏自己的计数器为准（每开一包 +1，多张包也只算 1 包）
    const save = readSave();
    if (save && Number.isFinite(save.draws)) {
      const d = Math.max(0, save.draws - state.baseline);
      if (d !== state.done) { state.done = d; render(); }
    }
    const reached = state.done >= state.target;

    // 升级弹窗：点掉继续
    const levelDialog = document.getElementById('levelDialog');
    if (levelDialog && !levelDialog.hidden) {
      const ok = document.getElementById('levelDialogOk');
      if (ok) { ok.click(); state.lastAction = now; }
      return;
    }

    // 名字包等需要输入的弹窗：等用户处理
    const dialog = document.getElementById('dialog');
    if (dialog && dialog.open) { setState('等待弹窗…'); return; }

    const screen = document.body.dataset.screen || 'home';
    const pouch = document.getElementById('pouch');
    const busy = pouch && pouch.getAttribute('aria-busy') === 'true';

    if (screen === 'home') {
      if (reached) {
        // 最后一张可能还在渲染（aria-busy），等它落到 result 页记完再收工
        if (!busy) stop('已完成');
        return;
      }
      if (save && save.packs && !(save.packs[save.currentPack] > 0)) { stop('卡包不足'); return; }
      const stage = document.getElementById('stage');
      if (!pouch) return;
      if (busy) return;
      if (stage && stage.classList.contains('opening')) return;
      pouch.click();
      state.lastAction = now;
      return;
    }

    if (screen === 'result') {
      recordCard();
      const cta = document.querySelector('.cta-row');
      const stage = document.getElementById('cardStage');
      if (cta && cta.classList.contains('waiting')) return;
      if (stage && stage.classList.contains('advancing')) return;
      const again = document.getElementById('againButton');
      if (again && cta && !cta.hidden) {
        again.click();
        state.lastAction = now;
      }
      return;
    }

    // 用户自己切到图鉴/市场/奖杯
    stop('已离开开包页');
  }

  /* --------------------------- 6. 出货记录 --------------------------- */

  function recordCard() {
    const card = document.getElementById('personCard');
    const nameEl = document.getElementById('personName');
    if (!card || !nameEl) return;

    const tier = [...card.classList].find((c) => TIERS.includes(c));
    if (!tier) return;

    const progress = document.getElementById('resultProgress');
    const prog = progress && !progress.hidden ? progress.textContent.trim() : '';
    const sig = `${prog}|${nameEl.textContent}|${tier}`;
    if (sig === state.lastSig) return;
    state.lastSig = sig;

    state.stats[tier] = (state.stats[tier] || 0) + 1;
    state.log.unshift({ tier, name: nameEl.textContent });
    if (state.log.length > 40) state.log.length = 40;
    render();

    if (ui && ui.stopRare.checked && (tier === 'SSR' || tier === 'UR')) slowForRare(tier);
  }

  /* ---------------------- 6.5 稀有度预警 / 市场领取 ---------------------- */

  // 撕裂动画一开始 #packWrap 的 data-tier 就是这包最好一张的稀有度（glowTier=pendingTier），
  // 比 renderPerson 读 matchMedia 更早，所以用它提前关掉极速，让这张卡走完整演出。
  function watchRare() {
    const wrap = document.getElementById('packWrap');
    if (!wrap || wrap.__hbRareWatch) return;
    wrap.__hbRareWatch = true;
    new MutationObserver(() => {
      if (!ui || !ui.stopRare.checked) return;
      const tier = Number(wrap.dataset.tier || 0);
      if (tier < 3) return;
      const save = readSave();
      if (!save || !save.pending) return;
      slowForRare(tier === 4 ? 'UR' : 'SSR');
    }).observe(wrap, { attributes: true, attributeFilter: ['data-tier'] });
  }

  function slowForRare(grade) {
    if (!state.running && !fastMode) return; // 本来就是慢速，不用管
    fastMode = false;                        // 这一包走完整演出
    state.slowRestore = true;
    ensureSlowWatcher();
    if (state.running) stop(`抽到 ${grade}，已暂停`);
    else setState(`抽到 ${grade}，已放慢`);
  }

  // 这张卡看完回到主页后，恢复用户原本的极速设置
  function ensureSlowWatcher() {
    if (state.slowTimer) return;
    state.slowTimer = setInterval(() => {
      if (!state.slowRestore) {
        clearInterval(state.slowTimer); state.slowTimer = 0; return;
      }
      const screen = document.body ? (document.body.dataset.screen || 'home') : 'home';
      const save = readSave();
      if (screen === 'home' && !(save && save.pending)) {
        state.slowRestore = false;
        fastMode = !!(ui && ui.fast.checked);
        clearInterval(state.slowTimer);
        state.slowTimer = 0;
      }
    }, 400);
  }

  function mmss(ms) {
    const s = Math.max(0, Math.ceil(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  // 与游戏 marketState() 同构：货架 15 分钟一换，基础包 5 分钟一领，金包按等级
  function marketInfo() {
    const save = readSave();
    if (!save) return null;
    const now = Date.now();
    const slot = Math.floor(now / SHELF_MS);
    const m = save.market;
    const shelfLeft = (slot + 1) * SHELF_MS - now;
    const baseLeft = Math.max(0, ((m && m.baseAt) || 0) + BASE_MS - now);
    const lv = (save.level && save.level.lv) || 1;
    const goldNeed = (Math.floor(((m && m.goldClaimLevel) || 0) / 10) + 1) * 10;
    const goldReady = lv >= goldNeed ? 1 : 0;

    let shelfReady;
    if (!m || !Array.isArray(m.offers) || m.offers.length !== 6) shelfReady = 6;
    else if (m.slot !== `15m#${slot}`) shelfReady = 6;
    else shelfReady = Math.max(0, 6 - (m.claimed || []).length);

    return {
      shelfLeft, baseLeft, goldReady,
      claimable: shelfReady + (baseLeft > 0 ? 0 : 1) + goldReady
    };
  }

  function renderMarketLine() {
    if (!ui) return;
    const info = marketInfo();
    if (!info) { ui.mktLine.textContent = '货架 —'; return; }
    ui.mktLine.innerHTML =
      `货架 <b>${mmss(info.shelfLeft)}</b> 后刷新 · 可领 <b>${info.claimable}</b> 个` +
      (info.baseLeft > 0 ? ` · 基础包 <b>${mmss(info.baseLeft)}</b>` : '');
  }

  function startClaim(manual) {
    if (!ui) return;
    if (state.running) { if (manual) setState('连抽中，先停下'); return; }
    const screen = document.body ? (document.body.dataset.screen || 'home') : 'home';
    if (screen !== 'home') { if (manual) setState('先回到主页'); return; }
    const dlg = document.getElementById('dialog');
    if (dlg && dlg.open) { if (manual) setState('有弹窗挡着'); return; }
    const btn = document.getElementById('marketButton');
    if (!btn) return;
    mkt.step = 1;
    mkt.at = performance.now();
    mkt.claimed = 0;
    if (manual) setState('打开市场…');
    btn.click();
  }

  function persist(save) {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(save)); } catch (e) {}
  }

  // 强行领取：把冷却重置 + 重掷货架，直接发金包（不管等级），再走界面把货架和基础包点掉
  function forceClaim() {
    if (!ui) return;
    if (state.running) { setState('连抽中，先停下'); return; }
    const screen = document.body ? (document.body.dataset.screen || 'home') : 'home';
    if (screen !== 'home') { setState('先回到主页'); return; }
    const save = readSave();
    if (!save) { setState('还没有存档'); return; }
    if (!save.market) save.market = { slot: '', offers: [], claimed: [], goldClaimLevel: 0, baseAt: 0 };
    const m = save.market;
    m.slot = '';      // 强制重掷一批新货架
    m.claimed = [];   // 六个全部回到可领
    m.baseAt = 0;     // 基础包 5 分钟冷却清零
    save.packs = save.packs || {};
    save.packs[MARKET_FREE] = (save.packs[MARKET_FREE] || 0) + 1; // 金包无视等级直接发
    persist(save);
    mkt.forced = 1;
    setState('强行领取…');
    startClaim(false);
  }

  // 市场只走界面点击（不直接改存档），每 1s 推进一次状态机
  function marketPulse() {
    if (!ui) return;
    renderMarketLine();
    const now = performance.now();

    if (mkt.step === 1) {
      if (now - mkt.at < 700) return;
      const screen = document.body ? (document.body.dataset.screen || 'home') : 'home';
      if (screen !== 'market') { mkt.step = 0; setState('市场没打开'); return; }
      const view = document.getElementById('marketView');
      let n = 0;
      if (view) {
        view.querySelectorAll('button.claim').forEach((b) => {
          if (b.disabled) return;
          if (!('claim' in b.dataset) && !('free' in b.dataset) && !('base' in b.dataset)) return;
          b.click();
          n += 1;
        });
      }
      mkt.claimed = n;
      mkt.step = 2;
      mkt.at = performance.now();
      return;
    }

    if (mkt.step === 2) {
      if (now - mkt.at < 900) return;
      const home = document.getElementById('homeButton');
      if (home) home.click();
      const n = mkt.claimed + (mkt.forced ? 1 : 0);
      mkt.step = 0;
      mkt.forced = 0;
      setState(n ? `市场领了 ${n} 个包` : '市场暂无新货');
      return;
    }

    if (!ui.autoMkt.checked) return;
    if (state.running) return;
    const screen = document.body ? (document.body.dataset.screen || 'home') : 'home';
    if (screen !== 'home') return;
    const dlg = document.getElementById('dialog');
    if (dlg && dlg.open) return;
    const info = marketInfo();
    if (!info || info.claimable <= 0) return;
    const t = Date.now();
    if (t - mkt.lastAuto < 20000) return;
    mkt.lastAuto = t;
    startClaim(false);
  }

  /* ----------------------------- 7. 启动 ----------------------------- */

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', buildPanel, { once: true });
  } else {
    buildPanel();
  }
})();
