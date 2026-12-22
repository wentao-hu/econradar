'use strict';

/* EconRadar 网页版
   数据由 Cloudflare Pages Functions（/api/data）在页面打开且可见时按需抓取并缓存 10 分钟，
   无人打开时不更新任何数据；异常时自动回退到同源静态快照 data/latest.json。
   约定：上涨红色、下跌绿色（A 股惯例）；数字前始终带 + / - 号。 */

/* ---------- 基础引用 ---------- */

const grids = {
  cn: document.getElementById('grid-cn'),
  global: document.getElementById('grid-global'),
  usmacro: document.getElementById('grid-usmacro'),
  bond: document.getElementById('grid-bond'),
  commodity: document.getElementById('grid-commodity'),
  cnIndex: document.getElementById('grid-cn-index'),
  usIndustry: document.getElementById('grid-us-industry'),
};

const pages = {
  overview: document.getElementById('page-overview'),
  market: document.getElementById('page-market'),
  industry: document.getElementById('page-industry'),
  fundflow: document.getElementById('page-fundflow'),
};

// 置顶区：每个页面一块，卡片可从该页任意板块移入
const pinnedGrids = {
  market: document.getElementById('grid-pinned-market'),
  industry: document.getElementById('grid-pinned-industry'),
};
const pinnedSections = {
  market: document.getElementById('pinned-market'),
  industry: document.getElementById('pinned-industry'),
};

// 普通板块 -> 所属页面，决定置顶卡片放在哪一页
const PAGE_GRIDS = {
  market: ['cn', 'global', 'bond', 'commodity', 'usmacro'],
  industry: ['cnIndex', 'usIndustry'],
};
const GRID_PAGE = {};
for (const [page, keys] of Object.entries(PAGE_GRIDS)) {
  for (const key of keys) GRID_PAGE[grids[key].id] = page;
}

const tabButtons = Array.from(document.querySelectorAll('.tab, .bottom-tab'));
const updateTimeEl = document.getElementById('update-time');
const statusDot = document.getElementById('status-dot');
const refreshBtn = document.getElementById('refresh-btn');
const toastEl = document.getElementById('toast');
const marketCountEl = document.getElementById('market-count');
const industryCountEl = document.getElementById('industry-count');

const CACHE_KEY = 'econradar-web-latest-v1';
const ORDER_PREFIX = 'econradar-web-card-order:';
const PIN_KEY = 'econradar-web-pinned-v1';
const DATA_API_URL = 'https://econradar-sync.pages.dev/api/data';
const DATA_FETCH_TIMEOUT_MS = 25000;
const AUTO_REFRESH_MS = 10 * 60 * 1000;
const MIN_RETRY_DELAY_MS = 60 * 1000;
const STALE_AFTER_MS = 25 * 60 * 1000;

// 跨设备排序同步：Cloudflare Pages Functions + KV，固定共享 key
const SYNC_URL = 'https://econradar-sync.pages.dev/api/order';
const SYNC_TIME_KEY = 'econradar-web-order-updated-at';
const SYNC_PULL_MS = 30 * 1000;

let state = { data: null, loading: false, fromCache: false };
let indPeriod = '1d';
let indSort = 'custom';
let indGroup = 'all';
let ovIndPeriod = '1d';
let cnIndexSortable = null;
let toastTimer = null;
let refreshTimer = null;
let syncPullTimer = null;
let ctxMenuEl = null;
let ctxMoveBtn = null;
let ctxTargetCard = null;

/* ---------- 页面切换与回退链路 ---------- */

let currentPage = 'overview';
let pageInitialized = false;
let historyDepth = 0;

function switchPage(page, { historyMode = 'push' } = {}) {
  closeContextMenu();
  if (!pages[page]) page = 'overview';

  const samePage = pageInitialized && page === currentPage;
  currentPage = page;
  pageInitialized = true;

  for (const [key, el] of Object.entries(pages)) el.hidden = key !== page;
  document.body.dataset.page = page;
  for (const btn of tabButtons) {
    const active = btn.dataset.page === page;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  }

  if (historyMode === 'replace') {
    historyDepth = 0;
    history.replaceState({ page, depth: 0 }, '', `#${page}`);
  } else if (historyMode === 'push' && !samePage) {
    historyDepth += 1;
    history.pushState({ page, depth: historyDepth }, '', `#${page}`);
  }

  // 切页回到顶部
  const rootEl = document.documentElement;
  const prevBehavior = rootEl.style.scrollBehavior;
  rootEl.style.scrollBehavior = 'auto';
  window.scrollTo(0, 0);
  rootEl.style.scrollBehavior = prevBehavior;

  // 刚切到可见的页面此前无法测量宽度，需要补一次字号适配
  refitAllTitles();
  refitAllPills();
}

for (const btn of tabButtons) {
  btn.addEventListener('click', () => switchPage(btn.dataset.page, { historyMode: 'push' }));
}

document.querySelectorAll('[data-jump-page]').forEach((btn) => {
  btn.addEventListener('click', () => switchPage(btn.dataset.jumpPage, { historyMode: 'push' }));
});

// 首屏固定进「概览」，建立初始历史栈基准；后续跳去市场/行业/资金时压栈，
// 手机左边缘右滑、浏览器/系统返回键及页内右滑手势均可直接回退到上一页（概览）
switchPage('overview', { historyMode: 'replace' });

window.addEventListener('popstate', (e) => {
  const st = e.state && typeof e.state === 'object' ? e.state : null;
  const target = (st && st.page) || location.hash.replace('#', '') || 'overview';
  if (st && typeof st.depth === 'number') historyDepth = st.depth;
  else historyDepth = Math.max(0, historyDepth - 1);
  switchPage(pages[target] ? target : 'overview', { historyMode: 'none' });
});

// 支持手动改 hash 切页
window.addEventListener('hashchange', () => {
  const page = location.hash.replace('#', '') || 'overview';
  if (pages[page] && page !== currentPage) switchPage(page, { historyMode: 'none' });
});

// 移动端页内右滑返回（补充原生边缘右滑，适配 PWA 独立窗口及屏幕中部右滑回退）
let swipeStart = null;
document.addEventListener(
  'touchstart',
  (e) => {
    if (currentPage === 'overview' || isDragging || e.touches.length !== 1) {
      swipeStart = null;
      return;
    }
    const t = e.touches[0];
    // 避开最左 24px（留给系统原生左边缘手势触发 popstate，防止双重触发连退两步）
    if (t.clientX < 24 || t.clientX > window.innerWidth * 0.72) {
      swipeStart = null;
      return;
    }
    swipeStart = { x: t.clientX, y: t.clientY, time: Date.now() };
  },
  { passive: true }
);

document.addEventListener(
  'touchmove',
  (e) => {
    if (!swipeStart) return;
    if (isDragging || e.touches.length !== 1) {
      swipeStart = null;
      return;
    }
    const t = e.touches[0];
    const dy = Math.abs(t.clientY - swipeStart.y);
    const dx = t.clientX - swipeStart.x;
    if (dy > 44 || dx < -12) swipeStart = null;
  },
  { passive: true }
);

document.addEventListener(
  'touchend',
  (e) => {
    if (!swipeStart || isDragging || currentPage === 'overview') {
      swipeStart = null;
      return;
    }
    const t = e.changedTouches[0];
    const dx = t.clientX - swipeStart.x;
    const dy = Math.abs(t.clientY - swipeStart.y);
    const dt = Date.now() - swipeStart.time;
    swipeStart = null;

    if (dx >= 72 && dy <= 42 && dx > dy * 1.8 && dt <= 500) {
      if (historyDepth > 0) {
        history.back();
      } else {
        switchPage('overview', { historyMode: 'replace' });
      }
    }
  },
  { passive: true }
);

/* ---------- 格式化 ---------- */

function fmtPrice(v) {
  if (v == null) return '--';
  return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
}

/** 始终带正负号：+1.23 / -0.45 */
function fmtSigned(v, suffix = '', digits = 2) {
  if (v == null) return '--';
  const sign = v > 0 ? '+' : v < 0 ? '-' : '+';
  return `${sign}${Math.abs(v).toFixed(digits)}${suffix}`;
}

function directionOf(pct) {
  if (pct == null || pct === 0) return 'flat';
  return pct > 0 ? 'up' : 'down';
}

/** ISO 时间 -> 北京时间 "MM-DD HH:mm" */
function fmtBeijing(iso) {
  if (!iso) return '--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--';
  return d
    .toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
    .replace(/\//g, '-');
}

/** 数据快照时间 -> 只取 "HH:mm"（同一天时更简洁） */
function fmtBeijingClock(iso) {
  if (!iso) return '--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--';
  return d.toLocaleTimeString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

/* ---------- 标题与 pill 的自适应字号 ---------- */

function applyTitle(titleEl, name) {
  titleEl.querySelector('.name').textContent = name;
  fitTitle(titleEl);
}

function fitTitle(titleEl) {
  titleEl.classList.remove('title-md', 'title-sm');
  const nameEl = titleEl.querySelector('.name');
  if (!titleEl.isConnected || !nameEl || nameEl.clientWidth === 0) return;
  // 溢出只体现在 overflow:hidden 的 .name 上，测 titleEl.scrollWidth 恒不溢出；
  // 不留 1px 容差：亚像素差也足以显示省略号

  if (nameEl.scrollWidth <= nameEl.clientWidth) return;
  titleEl.classList.add('title-md');
  if (nameEl.scrollWidth <= nameEl.clientWidth) return;
  titleEl.classList.replace('title-md', 'title-sm');
}

function refitAllTitles() {
  document.querySelectorAll('.card-title').forEach(fitTitle);
}

function fitPill(rowEl) {
  const pill = rowEl.querySelector('.pill');
  if (!pill) return;
  pill.classList.remove('pill-md', 'pill-sm', 'pill-xs');
  if (!rowEl.isConnected || rowEl.clientWidth === 0) return;
  if (rowEl.scrollWidth <= rowEl.clientWidth + 1) return;
  pill.classList.add('pill-md');
  if (rowEl.scrollWidth <= rowEl.clientWidth + 1) return;
  pill.classList.replace('pill-md', 'pill-sm');
  if (rowEl.scrollWidth <= rowEl.clientWidth + 1) return;
  pill.classList.replace('pill-sm', 'pill-xs');
}

function refitAllPills() {
  document.querySelectorAll('.card-row').forEach(fitPill);
}

let refitRaf = 0;
window.addEventListener('resize', () => {
  if (refitRaf) return;
  refitRaf = requestAnimationFrame(() => {
    refitRaf = 0;
    refitAllTitles();
    refitAllPills();
    // 手机端状态文案更短，跨断点时重新生成
    if (state.data) updateStatus({ fromCache: state.fromCache });
  });
});

/* ---------- 拖拽排序（桌面鼠标 + 移动端长按） ---------- */

let isDragging = false;

function orderKey(grid) {
  return `${ORDER_PREFIX}${grid.id}`;
}

function saveOrder(grid) {
  try {
    const codes = Array.from(grid.querySelectorAll('.card:not(.skeleton)')).map(
      (c) => c.dataset.code
    );
    localStorage.setItem(orderKey(grid), JSON.stringify(codes));
    queueSync();
  } catch (_) { /* 忽略持久化失败 */ }
}

function applySavedOrder(grid) {
  let saved = [];
  try {
    saved = JSON.parse(localStorage.getItem(orderKey(grid)) || '[]');
  } catch (_) {
    saved = [];
  }
  if (!Array.isArray(saved)) return;
  for (const code of saved) {
    const card = cardMap.get(code);
    if (card && card.parentElement === grid) grid.appendChild(card);
  }
}

/* ---------- 跨设备排序同步 ---------- */

let syncTimer = null;

function isCnIndexViewActive() {
  return indSort !== 'custom' || indGroup !== 'all';
}

/** 收集当前所有板块的卡片顺序（以 DOM 为准；中证行业处于筛选/排序视图时保持已存自定义顺序，不污染跨设备 KV） */
function collectOrders() {
  const orders = {};
  for (const grid of Object.values(grids)) {
    if (grid === grids.cnIndex && isCnIndexViewActive()) {
      try {
        const saved = JSON.parse(localStorage.getItem(orderKey(grid)) || 'null');
        if (Array.isArray(saved) && saved.length) orders[grid.id] = saved;
      } catch (_) { /* 忽略损坏本地顺序 */ }
      continue;
    }
    const codes = Array.from(grid.querySelectorAll('.card:not(.skeleton)')).map(
      (c) => c.dataset.code
    );
    if (codes.length) orders[grid.id] = codes;
  }
  return orders;
}

/** 拖拽结束后防抖上传，避免一次拖动连续触发多个请求 */
function queueSync() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(pushOrders, 800);
}

async function pushOrders() {
  const orders = collectOrders();
  if (!Object.keys(orders).length) return;
  const updatedAt = Date.now();
  try {
    const res = await fetch(SYNC_URL, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ updatedAt, orders, pins: pinnedCodes }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    localStorage.setItem(SYNC_TIME_KEY, String(updatedAt));
  } catch (err) {
    // 离线或服务不可用时只保留本地顺序，下次拖拽会重试
    console.warn('[sync] 排序上传失败', err);
  }
}

/** 拉取远端顺序：远端更新则覆盖本地；远端为空则把本机顺序初始化上去 */
async function pullOrders() {
  try {
    const res = await fetch(SYNC_URL, { cache: 'no-store' });
    if (!res.ok) return;
    const remote = await res.json();
    const localAt = Number(localStorage.getItem(SYNC_TIME_KEY)) || 0;

    if (!remote || !remote.orders || typeof remote.updatedAt !== 'number') {
      if (Object.keys(collectOrders()).length) queueSync();
      return;
    }
    if (remote.updatedAt <= localAt) return;

    for (const [gridId, codes] of Object.entries(remote.orders)) {
      if (!Array.isArray(codes)) continue;
      localStorage.setItem(`${ORDER_PREFIX}${gridId}`, JSON.stringify(codes));
    }
    if (Array.isArray(remote.pins)) {
      pinnedCodes = remote.pins.filter((code) => typeof code === 'string');
      localStorage.setItem(PIN_KEY, JSON.stringify(pinnedCodes));
    }
    localStorage.setItem(SYNC_TIME_KEY, String(remote.updatedAt));
    for (const grid of Object.values(grids)) applySavedOrder(grid);
    applyPins();
    applyIndustryView();
    refitAllTitles();
    refitAllPills();
  } catch (_) { /* 离线时保持本地顺序 */ }
}

/**
 * 没有用户手动排序过的板块，按数据源顺序排列。
 * 这样指标调整分组或数据源顺序变化时，卡片会跟着走；用户拖拽过的板块保持原样。
 */
function applyDataOrder(items) {
  for (const [group, grid] of Object.entries(grids)) {
    if (localStorage.getItem(orderKey(grid))) continue;
    for (const item of items) {
      if (item.group !== group) continue;
      const card = cardMap.get(item.code);
      if (card && card.parentElement === grid) grid.appendChild(card);
    }
  }
}

/* ---------- 置顶 ---------- */

let pinnedCodes = loadPinned();

function loadPinned() {
  try {
    const saved = JSON.parse(localStorage.getItem(PIN_KEY) || '[]');
    return Array.isArray(saved) ? saved.filter((code) => typeof code === 'string') : [];
  } catch (_) {
    return [];
  }
}

function savePinned() {
  try {
    localStorage.setItem(PIN_KEY, JSON.stringify(pinnedCodes));
  } catch (_) { /* 存储失败不影响本次操作 */ }
  queueSync();
}

function pageOfHomeGrid(grid) {
  return GRID_PAGE[grid.id];
}

function updatePinButton(card) {
  const btn = card.querySelector('.pin');
  if (!btn) return;
  const pinned = pinnedCodes.includes(card.dataset.code);
  card.classList.toggle('pinned', pinned);
  btn.classList.toggle('active', pinned);
  btn.setAttribute('aria-pressed', String(pinned));
  btn.title = pinned ? '取消置顶' : '置顶';
}

function updatePinnedSections() {
  for (const [page, grid] of Object.entries(pinnedGrids)) {
    if (!grid || !pinnedSections[page]) continue;
    const count = grid.querySelectorAll('.card:not(.skeleton)').length;
    pinnedSections[page].hidden = count === 0;
    const badge = pinnedSections[page].querySelector('.pinned-count');
    if (badge) badge.textContent = count ? `${count} 项` : '';
  }
}

/** 把已置顶的卡片按保存顺序放进各页置顶区 */
function applyPins() {
  for (const code of pinnedCodes) {
    const card = cardMap.get(code);
    if (!card || !card._homeGrid) continue;
    const grid = pinnedGrids[pageOfHomeGrid(card._homeGrid)];
    if (grid) grid.appendChild(card);
  }
  for (const card of cardMap.values()) updatePinButton(card);
  updatePinnedSections();
}

/** 取消置顶后回到原板块：有手动排序按手动顺序，否则按数据源顺序 */
function restoreHomeOrder(grid) {
  if (localStorage.getItem(orderKey(grid))) {
    applySavedOrder(grid);
    return;
  }
  if (state.data) applyDataOrder(collectItems(state.data));
}

function togglePin(card) {
  const code = card.dataset.code;
  const home = card._homeGrid;
  if (!code || !home) return;
  const page = pageOfHomeGrid(home);
  const target = pinnedGrids[page];
  if (!target) return;

  if (pinnedCodes.includes(code)) {
    pinnedCodes = pinnedCodes.filter((c) => c !== code);
    home.appendChild(card);
    restoreHomeOrder(home);
  } else {
    pinnedCodes.push(code);
    target.appendChild(card);
  }

  updatePinButton(card);
  updatePinnedSections();
  if (home === grids.cnIndex) applyIndustryView();
  savePinned();
  refitAllTitles();
  refitAllPills();
}

/* ---------- 拖拽排序 ---------- */

/**
 * 每个网格独立初始化 Sortable：只允许在同一板块内排序。
 * 鼠标直接拖拽；触摸设备长按 260ms 再拖，避免和页面滚动冲突。
 */
function sortableOptions(onEnd) {
  return {
    animation: 160,
    draggable: '.card:not(.skeleton)',
    delay: 260,
    delayOnTouchOnly: true,
    touchStartThreshold: 4,
    forceFallback: true,
    fallbackTolerance: 3,
    fallbackOnBody: true,
    ghostClass: 'sortable-ghost',
    chosenClass: 'sortable-chosen',
    dragClass: 'sortable-drag',
    scroll: true,
    bubbleScroll: true,
    onStart: () => {
      isDragging = true;
      closeContextMenu();
    },
    onEnd,
  };
}

function setupGridDnd(grid) {
  if (!window.Sortable) return;
  const instance = window.Sortable.create(
    grid,
    sortableOptions(() => {
      isDragging = false;
      reorderUsMacroGrid();
      saveOrder(grid);
    })
  );
  if (grid === grids.cnIndex) cnIndexSortable = instance;
}

/** 置顶区内部也可拖拽排序，顺序随置顶列表保存并同步 */
function setupPinnedDnd(grid) {
  if (!window.Sortable || !grid) return;
  window.Sortable.create(
    grid,
    sortableOptions(() => {
      isDragging = false;
      pinnedCodes = Array.from(grid.querySelectorAll('.card:not(.skeleton)')).map(
        (c) => c.dataset.code
      );
      savePinned();
      refitAllTitles();
      refitAllPills();
    })
  );
}

/* ---------- 卡片右键菜单：放在当前板块首位 ---------- */

const ALL_SORTABLE_GRIDS = new Set([
  ...Object.values(grids),
  ...Object.values(pinnedGrids).filter(Boolean),
]);
const PINNED_GRID_SET = new Set(Object.values(pinnedGrids).filter(Boolean));

function ensureContextMenu() {
  if (ctxMenuEl) return ctxMenuEl;
  const menu = document.createElement('div');
  menu.className = 'card-context-menu';
  menu.setAttribute('role', 'menu');
  menu.hidden = true;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'card-context-item';
  btn.setAttribute('role', 'menuitem');
  btn.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M5 5h14"/>' +
    '<path d="M12 19V9"/>' +
    '<polyline points="7 14 12 9 17 14"/>' +
    '</svg><span class="card-context-label">放在首位</span>';

  btn.addEventListener('click', () => {
    const card = ctxTargetCard;
    closeContextMenu();
    if (card) moveCardToFirst(card);
  });

  menu.appendChild(btn);
  document.body.appendChild(menu);
  ctxMenuEl = menu;
  ctxMoveBtn = btn;
  return menu;
}

function closeContextMenu() {
  if (ctxTargetCard) {
    ctxTargetCard.classList.remove('context-active');
    ctxTargetCard = null;
  }
  if (ctxMenuEl) ctxMenuEl.hidden = true;
}

function sectionNameOfGrid(grid) {
  const section = grid && grid.closest('section');
  const title = section && section.querySelector('.section-title');
  if (!title) return '该板块';
  // 去掉置顶区的数量角标文本
  const clone = title.cloneNode(true);
  clone.querySelectorAll('.pinned-count').forEach((el) => el.remove());
  return clone.textContent.trim() || '该板块';
}

function flashMovedCard(card) {
  card.classList.remove('just-moved');
  // 触发重排，保证连续操作同一张卡片也能重播动效
  void card.offsetWidth;
  card.classList.add('just-moved');
  clearTimeout(card._moveFlashTimer);
  card._moveFlashTimer = setTimeout(() => card.classList.remove('just-moved'), 700);
}

/** 将卡片移动到其当前所在板块（普通板块或置顶区）首位并持久化同步 */
function moveCardToFirst(card) {
  const grid = card.parentElement;
  if (!grid || !ALL_SORTABLE_GRIDS.has(grid)) return;
  if (grid === grids.usmacro && card.classList.contains('no-data')) return;
  if (grid === grids.cnIndex && isCnIndexViewActive()) return;

  const firstCard = grid.querySelector('.card:not(.skeleton)');
  if (!firstCard || firstCard === card) return;

  grid.insertBefore(card, firstCard);

  if (PINNED_GRID_SET.has(grid)) {
    const code = card.dataset.code;
    pinnedCodes = [code, ...pinnedCodes.filter((c) => c !== code)];
    savePinned();
  } else {
    reorderUsMacroGrid();
    saveOrder(grid);
  }

  refitAllTitles();
  refitAllPills();
  flashMovedCard(card);

  const name = card.querySelector('.card-title .name')?.textContent?.trim() || card.dataset.code;
  showToast(`已将「${name}」放在「${sectionNameOfGrid(grid)}」首位`);
}

function openContextMenu(card, clientX, clientY) {
  const grid = card.parentElement;
  if (!grid || !ALL_SORTABLE_GRIDS.has(grid)) return;

  closeContextMenu();
  const menu = ensureContextMenu();
  ctxTargetCard = card;
  card.classList.add('context-active');

  const firstCard = grid.querySelector('.card:not(.skeleton)');
  const isNoDataMacro = grid === grids.usmacro && card.classList.contains('no-data');
  const isLockedCnInd = grid === grids.cnIndex && isCnIndexViewActive();
  const isAlreadyFirst = firstCard === card;

  const labelEl = ctxMoveBtn.querySelector('.card-context-label');
  if (isNoDataMacro) {
    ctxMoveBtn.disabled = true;
    labelEl.textContent = '暂无数据不可移动';
  } else if (isLockedCnInd) {
    ctxMoveBtn.disabled = true;
    labelEl.textContent = '切回自定义可排序';
  } else if (isAlreadyFirst) {
    ctxMoveBtn.disabled = true;
    labelEl.textContent = '已在首位';
  } else {
    ctxMoveBtn.disabled = false;
    labelEl.textContent = '放在首位';
  }

  menu.hidden = false;
  const pad = 8;
  const rect = menu.getBoundingClientRect();
  const left = Math.max(pad, Math.min(clientX, window.innerWidth - rect.width - pad));
  const top = Math.max(pad, Math.min(clientY, window.innerHeight - rect.height - pad));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

document.addEventListener('contextmenu', (e) => {
  const card = e.target.closest('.card:not(.skeleton)');
  if (!card || !ALL_SORTABLE_GRIDS.has(card.parentElement)) {
    closeContextMenu();
    return;
  }
  e.preventDefault();
  openContextMenu(card, e.clientX, e.clientY);
});

document.addEventListener('pointerdown', (e) => {
  if (!ctxMenuEl || ctxMenuEl.hidden) return;
  if (!ctxMenuEl.contains(e.target)) closeContextMenu();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeContextMenu();
});

window.addEventListener('scroll', closeContextMenu, { capture: true, passive: true });
window.addEventListener('resize', closeContextMenu);
window.addEventListener('blur', closeContextMenu);

/* ---------- 卡片 ---------- */

const BOND_DETAIL_SLUGS = {
  globalbd_cn10yt: 'cn10',
  globalbd_cn30yt: 'cn30',
  globalbd_us2yt: 'us2',
  globalbd_us10yt: 'us10',
  globalbd_us30yt: 'us30',
};

/** 债券走站内官方原数据页（避免东财 PC 页在手机端被强制跳回首页），其余外链新窗口打开 */
function applyDetailLink(anchor, item) {
  const bondSlug = item && BOND_DETAIL_SLUGS[item.code];
  if (bondSlug) {
    anchor.href = `bonds.html?bond=${bondSlug}`;
    anchor.removeAttribute('target');
    anchor.removeAttribute('rel');
    anchor.title = `查看 ${item.name || ''} 历史原数据与走势`;
    return;
  }
  if (item && item.url) {
    anchor.href = item.url;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    anchor.title = `在新窗口打开 ${item.name || ''} 详情页`;
  }
}

function getIndustryPeriodVal(item, period) {
  if (!item) return null;
  if (period === '5d') return item.weekPct != null ? Number(item.weekPct) : null;
  if (period === '20d') return item.monthPct != null ? Number(item.monthPct) : null;
  return item.changePct != null ? Number(item.changePct) : null;
}

function buildMiniSparkSvg(series, dir) {
  if (!Array.isArray(series) || series.length < 2) return '';
  const vals = series.map(Number).filter(Number.isFinite);
  if (vals.length < 2) return '';
  const W = 68;
  const H = 26;
  const px = 2;
  const py = 3;
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const span = max - min || 1;
  const pts = vals.map((v, i) => [
    px + (i / (vals.length - 1)) * (W - px * 2),
    H - py - ((v - min) / span) * (H - py * 2),
  ]);
  const lineD = pts
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`)
    .join(' ');
  const areaD = `${lineD} L${pts[pts.length - 1][0].toFixed(1)},${H} L${pts[0][0].toFixed(1)},${H} Z`;
  const last = pts[pts.length - 1];
  const color = dir === 'up' ? 'var(--up)' : dir === 'down' ? 'var(--down)' : 'var(--flat)';
  return (
    `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">` +
    `<path d="${areaD}" fill="${color}" fill-opacity="0.10"/>` +
    `<path d="${lineD}" fill="none" stroke="${color}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="2.2" fill="${color}"/>` +
    '</svg>'
  );
}

function createCard(item) {
  const card = document.createElement('div');
  card.className = 'card loading';
  const valueFirst = item.group === 'usmacro';
  const isCnInd = item.group === 'cnIndex';
  if (valueFirst) card.classList.add('card-value-first');
  if (isCnInd) card.classList.add('card-cn-industry');
  card.dataset.code = item.code;
  if (item.sectorGroup) card.dataset.sgroup = item.sectorGroup;

  const title = document.createElement('div');
  title.className = 'card-title';
  title.innerHTML =
    '<a class="name" target="_blank" rel="noopener noreferrer" draggable="false"></a>' +
    '<span class="pin" role="button" tabindex="0" title="置顶" aria-pressed="false">' +
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M12 17v5"/>' +
    '<path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>' +
    '</svg></span>' +
    '<span class="grip" title="按住拖动卡片">⠿</span>';
  applyTitle(title, item.name);
  const pinBtn = title.querySelector('.pin');
  pinBtn.addEventListener('click', () => togglePin(card));
  pinBtn.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    togglePin(card);
  });
  const link = title.querySelector('.name');
  applyDetailLink(link, item);

  const row = document.createElement('div');
  row.className = 'card-row';
  const pill = document.createElement('span');
  pill.className = 'pill flat';
  pill.textContent = '--';
  const amt = document.createElement('span');
  amt.className = 'change-amt flat';

  const price = document.createElement('div');
  price.className = 'card-price';
  price.textContent = '--';

  const time = document.createElement('div');
  time.className = 'card-time';

  card.appendChild(title);
  if (valueFirst) {
    row.appendChild(price);
    row.appendChild(pill);
    card.appendChild(row);
    card.appendChild(amt);
  } else if (isCnInd) {
    const spark = document.createElement('div');
    spark.className = 'card-spark';
    row.appendChild(pill);
    row.appendChild(spark);
    card.appendChild(row);
    const metaRow = document.createElement('div');
    metaRow.className = 'card-ind-meta';
    const sub = document.createElement('span');
    sub.className = 'card-ind-sub';
    metaRow.appendChild(price);
    metaRow.appendChild(sub);
    card.appendChild(metaRow);
  } else {
    row.appendChild(pill);
    row.appendChild(amt);
    card.appendChild(row);
    card.appendChild(price);
  }
  card.appendChild(time);

  return card;
}

function updateCard(card, item) {
  card._item = item;
  if (item.sectorGroup) card.dataset.sgroup = item.sectorGroup;
  card.classList.remove('loading', 'skeleton');
  const titleEl = card.querySelector('.card-title');
  const priceEl = card.querySelector('.card-price');
  const pillEl = card.querySelector('.pill');
  const amtEl = card.querySelector('.change-amt');
  const sparkEl = card.querySelector('.card-spark');
  const indSubEl = card.querySelector('.card-ind-sub');
  const timeEl = card.querySelector('.card-time');

  if (item.error) {
    card.classList.add('no-data');
    priceEl.textContent = '--';
    priceEl.className = 'card-price';
    pillEl.className = 'pill flat';
    pillEl.textContent = '暂无数据';
    if (amtEl) {
      amtEl.textContent = '';
      amtEl.className = 'change-amt';
    }
    if (sparkEl) sparkEl.innerHTML = '';
    if (indSubEl) {
      indSubEl.textContent = '';
      indSubEl.className = 'card-ind-sub';
    }
    timeEl.textContent = '';
    fitPill(card.querySelector('.card-row'));
    return;
  }
  card.classList.remove('no-data');

  applyTitle(titleEl, item.name);
  applyDetailLink(titleEl.querySelector('.name'), item);

  // 美国宏观指标：主显示最新值（带单位），pill 为较上期变化，配角显示前值
  if (item.kind === 'macro') {
    const dir = directionOf(item.change);
    pillEl.className = `pill ${dir}`;
    pillEl.textContent = fmtSigned(item.change, item.unit, item.digits);
    amtEl.className = 'change-amt';
    amtEl.textContent =
      item.prev != null ? `前值 ${item.prev.toFixed(item.digits)}${item.unit}` : '';
    priceEl.textContent = `${item.value.toFixed(item.digits)}${item.unit}`;
    colorValue(priceEl, item, dir);
    timeEl.textContent = item.time || '';
    fitPill(card.querySelector('.card-row'));
    return;
  }

  // 债券市场：收益率本身已是百分比，变动直接展示加减 BP，不显示相对百分比
  if (item.group === 'bond') {
    const bp = bondBpValue(item);
    const dir = directionOf(bp);
    pillEl.className = `pill ${dir}`;
    pillEl.textContent = fmtBondBp(bp);
    amtEl.className = 'change-amt';
    amtEl.textContent =
      item.prev != null ? `前值 ${fmtBondYield(item.prev, item.digits)}` : '';
    priceEl.textContent = fmtBondYield(item.price, item.digits);
    colorValue(priceEl, item, dir);
    timeEl.textContent = item.time || '';
    fitPill(card.querySelector('.card-row'));
    return;
  }

  // 中证行业/主题：按所选周期（日 / 5日 / 20日）切换大字涨跌，并展示近 20 日走势线、点位、对比周期与成交额
  if (item.group === 'cnIndex') {
    const pct = getIndustryPeriodVal(item, indPeriod);
    const showVal = pct != null ? pct : Number(item.changePct);
    const dir = directionOf(showVal);
    pillEl.className = `pill ${dir}`;
    pillEl.textContent = Number.isFinite(showVal) ? fmtSigned(showVal, '%') : '--';
    priceEl.textContent = fmtPrice(item.price);
    priceEl.className = 'card-price';

    if (sparkEl) {
      const sArr = Array.isArray(item.series) ? item.series : [];
      const sparkDir =
        sArr.length >= 2 ? directionOf(Number(sArr[sArr.length - 1]) - Number(sArr[0])) : dir;
      sparkEl.innerHTML = buildMiniSparkSvg(sArr, sparkDir);
    }

    if (indSubEl) {
      let subText = '';
      let subDir = '';
      if (indPeriod === '1d' && item.weekPct != null) {
        subText = `5日 ${fmtSigned(Number(item.weekPct), '%', 1)}`;
        subDir = directionOf(Number(item.weekPct));
      } else if (indPeriod === '5d' && item.monthPct != null) {
        subText = `20日 ${fmtSigned(Number(item.monthPct), '%', 1)}`;
        subDir = directionOf(Number(item.monthPct));
      } else if (indPeriod === '20d' && item.changePct != null) {
        subText = `日 ${fmtSigned(Number(item.changePct), '%', 1)}`;
        subDir = directionOf(Number(item.changePct));
      }
      indSubEl.textContent = subText;
      indSubEl.className = subDir ? `card-ind-sub ${subDir}` : 'card-ind-sub';
    }

    const shortDate = String(item.time || '').replace(/^\d{4}-/, '');
    const amtText =
      item.turnoverYi != null && Number.isFinite(Number(item.turnoverYi))
        ? `${Number(item.turnoverYi).toFixed(0)}亿`
        : '';
    timeEl.textContent = [shortDate, amtText].filter(Boolean).join(' · ');
    fitPill(card.querySelector('.card-row'));
    return;
  }

  const dir = directionOf(item.changePct);
  pillEl.className = `pill ${dir}`;
  pillEl.textContent = fmtSigned(item.changePct, '%');
  priceEl.textContent = `${fmtPrice(item.price)}${item.unit || ''}`;
  colorValue(priceEl, item, dir);
  if (item.group === 'usmacro') {
    amtEl.className = 'change-amt';
    amtEl.textContent = item.prev != null ? `前值 ${fmtPrice(item.prev)}${item.unit || ''}` : '';
  } else if (amtEl) {
    amtEl.className = `change-amt ${dir}`;
    amtEl.textContent =
      item.change != null
        ? fmtSigned(item.change, '', Math.abs(item.change) >= 10 ? 2 : 3)
        : '';
  }
  timeEl.textContent = item.time || '';
  fitPill(card.querySelector('.card-row'));
}

function colorValue(priceEl, item, dir) {
  priceEl.className = item.group === 'usmacro' ? `card-price ${dir}` : 'card-price';
}

const cardMap = new Map();

function ensureCards(items) {
  // 清理已下线指标的旧卡片（例如首屏先渲染旧 localStorage 缓存，随后新快照删减了行业）
  const activeCodes = new Set();
  for (const item of items) {
    if (item && item.code && grids[item.group]) activeCodes.add(item.code);
  }
  for (const [code, card] of cardMap.entries()) {
    if (!activeCodes.has(code)) {
      card.remove();
      cardMap.delete(code);
    }
  }

  for (const item of items) {
    if (!item || !item.code) continue;
    const target = grids[item.group];
    if (!target) continue;

    const existing = cardMap.get(item.code);
    if (existing) {
      existing._homeGrid = target;
      // 指标调整分组（如国债独立为债券市场板块）时，把已有卡片迁到新网格；
      // 已置顶的卡片留在置顶区，由 applyPins 按新归属重新放置
      if (!pinnedCodes.includes(item.code) && existing.parentElement !== target) {
        target.appendChild(existing);
      }
      continue;
    }

    const card = createCard(item);
    card._homeGrid = target;
    cardMap.set(item.code, card);
    target.appendChild(card);
  }
  for (const grid of Object.values(grids)) applySavedOrder(grid);
  applyDataOrder(items);
  applyPins();
  refitAllTitles();
  refitAllPills();
}

function renderItems(items) {
  ensureCards(items);
  for (const item of items) {
    const card = cardMap.get(item.code);
    if (card) updateCard(card, item);
  }
  if (items.some((it) => it.group === 'usmacro')) reorderUsMacroGrid();
  updateIndustryGroupBadges();
  applyIndustryView();
}

const IND_GROUP_BASE_LABELS = {
  all: '全部',
  tech: '科技通信',
  mfg: '制造能源公用',
  cons: '消费医药',
  fin: '金融地产建材',
  res: '资源国防',
};

function updateIndustryGroupBadges() {
  const ctrl = document.getElementById('ind-group-ctrl');
  if (!ctrl || !state.data) return;
  const cnItems = (state.data.industries || []).filter((it) => it && it.group === 'cnIndex');
  const counts = { all: cnItems.length };
  for (const it of cnItems) {
    if (it.sectorGroup) counts[it.sectorGroup] = (counts[it.sectorGroup] || 0) + 1;
  }
  ctrl.querySelectorAll('.ind-group-pill').forEach((btn) => {
    const key = btn.dataset.sgroup;
    const base = IND_GROUP_BASE_LABELS[key] || key;
    const n = counts[key] || 0;
    btn.textContent = n ? `${base} ${n}` : base;
  });
}

function applyIndustryView() {
  const grid = grids.cnIndex;
  if (!grid) return;
  const cards = Array.from(grid.querySelectorAll('.card:not(.skeleton)'));
  const locked = isCnIndexViewActive();

  grid.classList.toggle('dnd-locked', locked);
  if (cnIndexSortable) cnIndexSortable.option('disabled', locked);

  // 1. 分组显隐（置顶区卡片常驻不受筛选影响）
  let visibleCount = 0;
  for (const card of cards) {
    const match = indGroup === 'all' || card.dataset.sgroup === indGroup;
    card.hidden = !match;
    if (match) visibleCount += 1;
  }

  // 2. 排序：自定义模式恢复保存/数据顺序；排行模式按当前周期涨跌幅或成交额临时重排 DOM（不写 KV）
  if (indSort === 'custom') {
    if (localStorage.getItem(orderKey(grid))) {
      applySavedOrder(grid);
    } else if (state.data) {
      applyDataOrder(collectItems(state.data));
    }
  } else {
    const metricOf = (card) => {
      const it = card._item;
      if (!it || it.error) return null;
      if (indSort === 'amt_desc') {
        return it.turnoverYi != null && Number.isFinite(Number(it.turnoverYi))
          ? Number(it.turnoverYi)
          : null;
      }
      return getIndustryPeriodVal(it, indPeriod);
    };
    const sorted = [...cards].sort((a, b) => {
      const va = metricOf(a);
      const vb = metricOf(b);
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      return indSort === 'pct_asc' ? va - vb : vb - va;
    });
    for (const card of sorted) grid.appendChild(card);
  }

  const countEl = document.getElementById('cn-index-count');
  if (countEl && cards.length) {
    countEl.textContent =
      indGroup === 'all' ? `${cards.length} 项` : `${visibleCount} / ${cards.length} 项`;
  }
}

function refreshCnIndustryCards() {
  for (const card of cardMap.values()) {
    if (card._item && card._item.group === 'cnIndex') {
      updateCard(card, card._item);
    }
  }
  applyIndustryView();
  refitAllTitles();
  refitAllPills();
}

/**
 * 美国宏观经济板块：获取失败/无数据的卡片自动排到板块末尾。
 * 只做稳定分区，正常卡片之间保持原有相对顺序（含用户手动拖拽的结果）。
 */
function reorderUsMacroGrid() {
  const grid = grids.usmacro;
  const cards = Array.from(grid.querySelectorAll('.card:not(.skeleton)'));
  const noData = cards.filter((c) => c.classList.contains('no-data'));
  if (!noData.length) return;
  const desired = cards.filter((c) => !c.classList.contains('no-data')).concat(noData);
  if (cards.every((c, i) => c === desired[i])) return;
  for (const card of desired) grid.appendChild(card);
}

/* ---------- 骨架屏 ---------- */

function makeSkeleton() {
  const el = document.createElement('div');
  el.className = 'card skeleton';
  el.innerHTML =
    '<div class="skeleton-line w-60"></div>' +
    '<div class="skeleton-line w-40"></div>' +
    '<div class="skeleton-line w-80"></div>' +
    '<div class="skeleton-line w-30"></div>';
  return el;
}

function showSkeletons() {
  for (const grid of Object.values(grids)) {
    if (grid.querySelector('.card:not(.skeleton)')) continue;
    if (grid.querySelector('.skeleton')) continue;
    for (let i = 0; i < 5; i += 1) grid.appendChild(makeSkeleton());
  }
}

function clearSkeletons() {
  document.querySelectorAll('.card.skeleton').forEach((el) => el.remove());
}

/* ---------- 本地缓存：先显后刷 ---------- */

function loadCache() {
  try {
    const cached = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    if (
      cached &&
      cached.data &&
      cached.data.schemaVersion === 1 &&
      typeof cached.data.generatedAt === 'string'
    ) {
      return cached.data;
    }
  } catch (_) { /* 缓存损坏时按无缓存处理 */ }
  return null;
}

function saveCache(data) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ savedAt: Date.now(), data }));
  } catch (_) { /* 存储失败不影响主流程 */ }
}

/* ---------- 资金流向 ---------- */

const FF_RANGE_LABELS = { today: '今日', '5d': '5日', '10d': '10日' };
let ffRange = 'today';

function fmtYi(v) {
  if (v == null || Number.isNaN(Number(v))) return '--';
  const sign = v > 0 ? '+' : v < 0 ? '-' : '';
  return `${sign}${(Math.abs(v) / 1e8).toFixed(1)}亿`;
}

function renderFfChart(container, boards, dir) {
  container.innerHTML = '';
  if (!Array.isArray(boards) || !boards.length) {
    const empty = document.createElement('div');
    empty.className = 'ff-empty';
    empty.textContent = '暂无数据';
    container.appendChild(empty);
    return;
  }
  const maxAbs = Math.max(...boards.map((b) => Math.abs(b.amount)), 1);
  for (const b of boards) {
    const row = document.createElement('div');
    row.className = 'ff-row';

    const name = document.createElement('span');
    name.className = 'ff-name';
    name.textContent = b.name;
    name.title = b.name;

    const track = document.createElement('div');
    track.className = `ff-track ${dir}`;
    const bar = document.createElement('div');
    bar.className = 'ff-bar';
    bar.style.width = `${(Math.abs(b.amount) / maxAbs) * 100}%`;
    track.appendChild(bar);

    const value = document.createElement('span');
    value.className = `ff-value ${dir === 'in' ? 'up' : 'down'}`;
    value.textContent = fmtYi(b.amount);

    row.appendChild(name);
    row.appendChild(track);
    row.appendChild(value);
    container.appendChild(row);
  }
}

function renderFundFlow() {
  const data = state.data && state.data.fundflow ? state.data.fundflow[ffRange] : null;
  const label = FF_RANGE_LABELS[ffRange] || FF_RANGE_LABELS.today;
  const inflowEl = document.getElementById('ff-inflow');
  const outflowEl = document.getElementById('ff-outflow');
  const stampEl = document.getElementById('ff-stamp');

  if (!data) {
    inflowEl.innerHTML = '<div class="ff-empty">暂无数据，可稍后刷新重试</div>';
    outflowEl.innerHTML = '<div class="ff-empty">暂无数据，可稍后刷新重试</div>';
    document.getElementById('ff-inflow-total').textContent = `${label}主力净流入合计：--`;
    document.getElementById('ff-outflow-total').textContent = `${label}主力净流出合计：--`;
    stampEl.textContent = '';
    return;
  }

  renderFfChart(inflowEl, data.inflow, 'in');
  renderFfChart(outflowEl, data.outflow, 'out');
  document.getElementById('ff-inflow-total').textContent =
    `${label}主力净流入合计：${fmtYi(data.inflowTotal)}（TOP10 板块）`;
  document.getElementById('ff-outflow-total').textContent =
    `${label}主力净流出合计：${fmtYi(data.outflowTotal)}（TOP10 板块）`;
  stampEl.textContent = state.data.generatedAt
    ? `数据快照 ${fmtBeijing(state.data.generatedAt)}`
    : '';
}

document.querySelectorAll('input[name="ff-range"]').forEach((radio) => {
  radio.addEventListener('change', () => {
    if (!radio.checked) return;
    ffRange = radio.value;
    renderFundFlow();
  });
});

/* ---------- 状态与提示 ---------- */

function isCompactView() {
  return window.matchMedia('(max-width: 767px)').matches;
}

function setStatus(kind, fullText, shortText) {
  statusDot.className = `status-dot${kind ? ` ${kind}` : ''}`;
  updateTimeEl.textContent =
    isCompactView() && shortText ? shortText : fullText;
}

function showToast(message) {
  toastEl.textContent = message;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 4200);
}

function flattenStatuses(sourceStatus) {
  const out = [];
  for (const value of Object.values(sourceStatus || {})) {
    if (!value || typeof value !== 'object') continue;
    if ('ok' in value || 'stale' in value) out.push(value);
    else out.push(...Object.values(value));
  }
  return out.filter((v) => v && typeof v === 'object');
}

function updateStatus({ fromCache = false } = {}) {
  const data = state.data;
  if (!data) return;
  const time = fmtBeijingClock(data.generatedAt);
  if (fromCache) {
    setStatus(
      '',
      `缓存 · ${fmtBeijing(data.generatedAt)}`,
      `缓存 ${time}`
    );
    return;
  }
  const statuses = flattenStatuses(data.sourceStatus);
  const hasStale = statuses.some((s) => s.stale);
  const hasFail = statuses.some((s) => s.ok === false);
  const age = Date.now() - new Date(data.generatedAt).getTime();

  if (hasFail) {
    setStatus('warn', `更新于 ${time} · 部分数据未更新`, `${time} · 部分未更新`);
  } else if (hasStale) {
    setStatus('warn', `更新于 ${time} · 部分沿用上次`, `${time} · 部分沿用`);
  } else if (Number.isFinite(age) && age > STALE_AFTER_MS) {
    setStatus('warn', `更新于 ${time} · 数据可能延迟`, `${time} · 可能延迟`);
  } else {
    setStatus('live', `更新于 ${time}`, time);
  }
}

function updateCounts() {
  const market = document.querySelectorAll('#page-market .card:not(.skeleton)').length;
  const industry = document.querySelectorAll('#page-industry .card:not(.skeleton)').length;
  marketCountEl.textContent = market ? `${market} 项` : '';
  industryCountEl.textContent = industry ? `${industry} 项` : '';
}

/* ---------- 概览总览页 ---------- */

const OV_INDEX_LIST = [
  { code: 'sh000001', label: '上证指数', region: 'cn' },
  { code: 'sh000300', label: '沪深300', region: 'cn' },
  { code: 'sz399006', label: '创业板指', region: 'cn' },
  { code: 'sh000688', label: '科创50', region: 'cn' },
  { code: 'gb_inx', label: '标普500', region: 'global' },
  { code: 'gb_ixic', label: '纳斯达克', region: 'global' },
  { code: 'gb_dji', label: '道琼斯', region: 'global' },
  { code: 'int_nikkei', label: '日经225', region: 'global' },
  { code: 'rt_hkHSI', label: '恒生指数', region: 'global' },
];

const OV_BOND_LIST = [
  { code: 'globalbd_cn10yt', slug: 'cn10', label: '中国 10Y', shortLabel: '中债10Y', region: 'cn' },
  { code: 'globalbd_cn30yt', slug: 'cn30', label: '中国 30Y', shortLabel: '中债30Y', region: 'cn' },
  { code: 'globalbd_us2yt', slug: 'us2', label: '美债 2Y', shortLabel: '美债2Y', region: 'us' },
  { code: 'globalbd_us10yt', slug: 'us10', label: '美债 10Y', shortLabel: '美债10Y', region: 'us' },
  { code: 'globalbd_us30yt', slug: 'us30', label: '美债 30Y', shortLabel: '美债30Y', region: 'us' },
];

function fmtIndexPrice(v) {
  if (v == null || !Number.isFinite(Number(v))) return '--';
  return Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function bondBpValue(item) {
  if (!item || item.error) return null;
  let bp = null;
  if (item.changeBp != null && Number.isFinite(Number(item.changeBp))) {
    bp = Number(item.changeBp);
  } else if (item.change != null && Number.isFinite(Number(item.change))) {
    bp = Number((Number(item.change) * 100).toFixed(2));
  }
  if (bp == null || !Number.isFinite(bp)) return null;
  return Math.abs(bp) < 0.005 ? 0 : bp;
}

function fmtBondBp(bp) {
  if (bp == null || !Number.isFinite(bp)) return '--';
  if (Math.abs(bp) < 0.005) return '0bp';
  const sign = bp > 0 ? '+' : '-';
  const num = Math.abs(bp).toFixed(2).replace(/\.?0+$/, '');
  return `${sign}${num}bp`;
}

function fmtBondYield(v, digits) {
  if (v == null || !Number.isFinite(Number(v))) return '--';
  const d = Number.isInteger(digits) ? digits : 3;
  return `${Number(v).toFixed(d)}%`;
}

function makePctNode(val, { pill = false } = {}) {
  const span = document.createElement('span');
  if (val == null || !Number.isFinite(Number(val))) {
    span.className = pill ? 'ov-day-pill flat' : 'ov-pct flat';
    span.textContent = '--';
    return span;
  }
  const dir = directionOf(Number(val));
  span.className = pill ? `ov-day-pill ${dir}` : `ov-pct ${dir}`;
  span.textContent = fmtSigned(Number(val), '%');
  return span;
}

function renderOverviewIndices(indices) {
  const tbody = document.getElementById('ov-indices-body');
  if (!tbody) return;
  const byCode = new Map((indices || []).filter((it) => it && it.code).map((it) => [it.code, it]));
  tbody.innerHTML = '';

  let prevRegion = '';
  for (const spec of OV_INDEX_LIST) {
    const item = byCode.get(spec.code);
    const tr = document.createElement('tr');
    if (prevRegion && prevRegion !== spec.region) tr.classList.add('ov-group-start');
    prevRegion = spec.region;

    const tdName = document.createElement('td');
    tdName.className = 'col-name';
    if (item && item.url) {
      const a = document.createElement('a');
      a.className = 'ov-link';
      a.href = item.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = spec.label;
      a.title = `打开 ${item.name || spec.label} 详情页`;
      tdName.appendChild(a);
    } else {
      tdName.textContent = spec.label;
    }

    const valid = item && !item.error;
    const tdPrice = document.createElement('td');
    tdPrice.className = 'col-num col-price';
    tdPrice.textContent = valid ? fmtIndexPrice(item.price) : '--';

    const tdDay = document.createElement('td');
    tdDay.className = 'col-num col-day';
    tdDay.appendChild(makePctNode(valid ? item.changePct : null, { pill: true }));

    const tdWeek = document.createElement('td');
    tdWeek.className = 'col-num';
    tdWeek.appendChild(makePctNode(valid ? item.weekPct : null));

    const tdMonth = document.createElement('td');
    tdMonth.className = 'col-num';
    tdMonth.appendChild(makePctNode(valid ? item.monthPct : null));

    tr.append(tdName, tdPrice, tdDay, tdWeek, tdMonth);
    tbody.appendChild(tr);
  }
}

function renderOverviewBonds(indices, usbond) {
  const tbody = document.getElementById('ov-bonds-body');
  const mobileEl = document.getElementById('ov-bonds-mobile');
  if (!tbody || !mobileEl) return;

  const byCode = new Map(
    [...(indices || []), ...(usbond || [])]
      .filter((it) => it && it.code)
      .map((it) => [it.code, it])
  );

  // 桌面端：5 行报价表（收益率 + 日变动 BP，不展示相对百分比）
  tbody.innerHTML = '';
  let prevRegion = '';
  for (const spec of OV_BOND_LIST) {
    const item = byCode.get(spec.code);
    const valid = item && !item.error;
    const tr = document.createElement('tr');
    if (prevRegion && prevRegion !== spec.region) tr.classList.add('ov-group-start');
    prevRegion = spec.region;

    const tdName = document.createElement('td');
    tdName.className = 'col-name';
    const a = document.createElement('a');
    a.className = 'ov-link';
    a.href = `bonds.html?bond=${spec.slug}`;
    a.textContent = spec.label;
    a.title = `查看 ${spec.label} 官方原数据与历史走势`;
    tdName.appendChild(a);

    const tdYield = document.createElement('td');
    tdYield.className = 'col-num ov-yield';
    tdYield.textContent = valid ? fmtBondYield(item.price, item.digits) : '--';

    const bp = valid ? bondBpValue(item) : null;
    const dir = directionOf(bp);
    const tdBp = document.createElement('td');
    tdBp.className = 'col-num';
    const pill = document.createElement('span');
    pill.className = `ov-day-pill ${dir}`;
    pill.textContent = valid ? fmtBondBp(bp) : '--';
    tdBp.appendChild(pill);

    tr.append(tdName, tdYield, tdBp);
    tbody.appendChild(tr);
  }

  // 手机端：中债 2 列 + 美债 3 列紧凑报价矩阵（每格仅展示品种、BP 变动与收益率）
  mobileEl.innerHTML = '';
  const cnRow = document.createElement('div');
  cnRow.className = 'ov-bond-row cols-2';
  const usRow = document.createElement('div');
  usRow.className = 'ov-bond-row cols-3';

  for (const spec of OV_BOND_LIST) {
    const item = byCode.get(spec.code);
    const valid = item && !item.error;
    const cell = document.createElement('a');
    cell.className = 'ov-bond-cell';
    cell.href = `bonds.html?bond=${spec.slug}`;

    const bp = valid ? bondBpValue(item) : null;
    const dir = directionOf(bp);

    const top = document.createElement('div');
    top.className = 'ov-bond-cell-top';
    const nameEl = document.createElement('span');
    nameEl.className = 'ov-bond-cell-name';
    nameEl.textContent = spec.shortLabel;
    const bpEl = document.createElement('span');
    bpEl.className = `ov-bond-cell-pct ${dir}`;
    bpEl.textContent = valid ? fmtBondBp(bp) : '--';
    top.append(nameEl, bpEl);

    const bot = document.createElement('div');
    bot.className = 'ov-bond-cell-bot';
    const valEl = document.createElement('span');
    valEl.className = 'ov-bond-cell-val';
    valEl.textContent = valid ? fmtBondYield(item.price, item.digits) : '--';
    bot.appendChild(valEl);

    cell.append(top, bot);
    (spec.region === 'cn' ? cnRow : usRow).appendChild(cell);
  }
  mobileEl.append(cnRow, usRow);
}

function renderRankList(container, items, { maxAbs, dirKind, fmtVal }) {
  container.innerHTML = '';
  if (!Array.isArray(items) || !items.length) {
    const empty = document.createElement('div');
    empty.className = 'ov-empty';
    empty.textContent = '暂无数据';
    container.appendChild(empty);
    return;
  }
  const denom = Math.max(maxAbs || 0, 1e-6);
  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'ov-rank-item';

    const top = document.createElement('div');
    top.className = 'ov-rank-top';

    const nameNode = document.createElement(item.url ? 'a' : 'span');
    nameNode.className = item.url ? 'ov-rank-name ov-link' : 'ov-rank-name';
    nameNode.textContent = item.displayName;
    nameNode.title = item.fullName || item.displayName;
    if (item.url) {
      nameNode.href = item.url;
      nameNode.target = '_blank';
      nameNode.rel = 'noopener noreferrer';
    }

    const valNode = document.createElement('span');
    const dir = item.dir || dirKind;
    valNode.className = `ov-rank-val ${dir}`;
    valNode.textContent = fmtVal(item.value);

    top.append(nameNode, valNode);

    const barTrack = document.createElement('div');
    barTrack.className = 'ov-rank-track';
    const barFill = document.createElement('div');
    barFill.className = `ov-rank-bar ${dir}`;
    barFill.style.width = `${Math.max(6, Math.min(100, (Math.abs(item.value) / denom) * 100))}%`;
    barTrack.appendChild(barFill);

    row.append(top, barTrack);
    container.appendChild(row);
  }
}

function shortIndustryName(name) {
  return String(name || '').replace(/行业$/, '');
}

const OV_IND_PERIOD_LABEL = { '1d': '日', '5d': '近5日', '20d': '近20日' };

function renderOverviewIndustries(industries) {
  const upEl = document.getElementById('ov-ind-up');
  const downEl = document.getElementById('ov-ind-down');
  const dateEl = document.getElementById('ov-ind-date');
  const moreEl = document.getElementById('ov-ind-more');
  if (!upEl || !downEl) return;

  // 全部中证行业/主题横向比较（统一收盘口径）
  const allCn = (industries || []).filter((it) => it && it.group === 'cnIndex' && !it.error);
  if (moreEl && allCn.length) {
    moreEl.textContent = `全部 ${allCn.length} 行业 ›`;
  }

  const valid = allCn
    .map((it) => ({ item: it, val: getIndustryPeriodVal(it, ovIndPeriod) }))
    .filter((x) => x.val != null && Number.isFinite(x.val));

  if (dateEl) {
    const sampleTime = allCn.find((it) => it.time)?.time || '';
    const m = sampleTime.match(/\d{4}-(\d{2}-\d{2})/);
    const pLab = OV_IND_PERIOD_LABEL[ovIndPeriod] || '日';
    dateEl.textContent = m ? `${m[1]} · ${pLab}` : `${pLab} TOP3`;
  }

  if (!valid.length) {
    renderRankList(upEl, [], { maxAbs: 1, dirKind: 'up', fmtVal: (v) => fmtSigned(v, '%') });
    renderRankList(downEl, [], { maxAbs: 1, dirKind: 'down', fmtVal: (v) => fmtSigned(v, '%') });
    return;
  }

  const byDesc = [...valid].sort((a, b) => b.val - a.val);
  const byAsc = [...valid].sort((a, b) => a.val - b.val);
  const topUp = byDesc.slice(0, 3).map(({ item: it, val }) => ({
    displayName: shortIndustryName(it.name),
    fullName: it.name,
    value: val,
    dir: directionOf(val),
    url: it.url,
  }));
  const topDown = byAsc.slice(0, 3).map(({ item: it, val }) => ({
    displayName: shortIndustryName(it.name),
    fullName: it.name,
    value: val,
    dir: directionOf(val),
    url: it.url,
  }));
  const maxAbs = Math.max(...topUp.concat(topDown).map((x) => Math.abs(x.value)), 0.1);

  renderRankList(upEl, topUp, { maxAbs, dirKind: 'up', fmtVal: (v) => fmtSigned(v, '%') });
  renderRankList(downEl, topDown, { maxAbs, dirKind: 'down', fmtVal: (v) => fmtSigned(v, '%') });
}

function renderOverviewFundFlow(fundflow) {
  const inEl = document.getElementById('ov-ff-in');
  const outEl = document.getElementById('ov-ff-out');
  if (!inEl || !outEl) return;

  const today = fundflow && fundflow.today;
  const inflow = (today && Array.isArray(today.inflow) ? today.inflow : []).slice(0, 3).map((b) => ({
    displayName: b.name,
    fullName: b.name,
    value: Number(b.amount),
    dir: 'up',
  }));
  const outflow = (today && Array.isArray(today.outflow) ? today.outflow : []).slice(0, 3).map((b) => ({
    displayName: b.name,
    fullName: b.name,
    value: Number(b.amount),
    dir: 'down',
  }));
  const maxAbs = Math.max(...inflow.concat(outflow).map((x) => Math.abs(x.value)), 1);

  renderRankList(inEl, inflow, { maxAbs, dirKind: 'up', fmtVal: fmtYi });
  renderRankList(outEl, outflow, { maxAbs, dirKind: 'down', fmtVal: fmtYi });
}

function renderOverview(payload) {
  if (!payload) return;
  renderOverviewIndices(payload.indices);
  renderOverviewBonds(payload.indices, payload.usbond);
  renderOverviewIndustries(payload.industries);
  renderOverviewFundFlow(payload.fundflow);
}

/* ---------- 数据渲染 ---------- */

/** 数据快照里的全部指标，按板块归组由 item.group 决定 */
function collectItems(payload) {
  return [
    ...(payload.indices || []),
    ...(payload.usbond || []),
    ...(payload.usmacro || []),
    ...(payload.pce || []),
    ...(payload.industries || []),
  ].filter((item) => item && item.code && item.group);
}

function applyPayload(payload, { fromCache = false } = {}) {
  if (!payload || !Array.isArray(payload.indices)) throw new Error('数据格式不正确');
  state.data = payload;
  state.fromCache = fromCache;

  const items = collectItems(payload);

  clearSkeletons();
  renderOverview(payload);
  renderItems(items);
  renderFundFlow();
  updateStatus({ fromCache });
  updateCounts();
  if (!fromCache) {
    saveCache(payload);
    pullOrders();
  }
}

async function fetchJsonWithTimeout(url, timeoutMs = DATA_FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    return { payload, cacheHeader: res.headers.get('X-EconRadar-Cache') || '' };
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('请求超时');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchLatest({ force = false } = {}) {
  const apiUrl = force ? `${DATA_API_URL}?force=1&_=${Date.now()}` : `${DATA_API_URL}?_=${Date.now()}`;
  try {
    return await fetchJsonWithTimeout(apiUrl);
  } catch (apiErr) {
    // 主接口偶发不可达时回退到同源静态兜底快照，避免首屏无数据
    try {
      const fallback = await fetchJsonWithTimeout(`data/latest.json?_=${Date.now()}`, 8000);
      return { ...fallback, fallback: true };
    } catch (_) {
      throw apiErr;
    }
  }
}

function getDataAgeMs() {
  if (!state.data || !state.data.generatedAt) return Infinity;
  const ts = Date.parse(state.data.generatedAt);
  return Number.isFinite(ts) ? Date.now() - ts : Infinity;
}

function stopBackgroundTimers() {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  if (syncPullTimer) {
    clearInterval(syncPullTimer);
    syncPullTimer = null;
  }
}

/** 仅在页面前台可见时预约下一次 10 分钟自动更新；不可见时彻底停表零请求 */
function scheduleNextRefresh(overrideDelayMs) {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  if (document.hidden) return;

  let delay = overrideDelayMs;
  if (typeof delay !== 'number') {
    const age = getDataAgeMs();
    if (!Number.isFinite(age) || age < 0) {
      delay = AUTO_REFRESH_MS;
    } else if (age >= AUTO_REFRESH_MS) {
      delay = MIN_RETRY_DELAY_MS;
    } else {
      // 预留 1.5s 余量，确保请求抵达服务端时刚好跨过 10 分钟缓存有效期
      delay = Math.min(AUTO_REFRESH_MS, Math.max(15 * 1000, AUTO_REFRESH_MS - age + 1500));
    }
  }

  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    if (!document.hidden) loadData({ auto: true });
  }, delay);
}

function startSyncPull() {
  if (syncPullTimer || document.hidden) return;
  syncPullTimer = setInterval(() => {
    if (!document.hidden) pullOrders();
  }, SYNC_PULL_MS);
}

async function loadData({ manual = false, auto = false } = {}) {
  if (state.loading) return;
  if (auto && document.hidden) return;

  state.loading = true;
  if (manual) {
    refreshBtn.disabled = true;
    refreshBtn.classList.add('spinning');
  }

  let nextDelayOverride;
  try {
    const { payload, cacheHeader, fallback } = await fetchLatest({ force: manual });
    const unchanged =
      auto && !state.fromCache && state.data && state.data.generatedAt === payload.generatedAt;

    // 用户正在拖拽时不要重排卡片，15 秒后再补一次无感刷新
    if (auto && isDragging) {
      nextDelayOverride = 15 * 1000;
      return;
    }
    if (unchanged) {
      updateStatus();
      return;
    }
    applyPayload(payload);
    if (manual) {
      if (fallback) {
        showToast(`实时接口暂不可用，已加载兜底快照 · ${fmtBeijing(payload.generatedAt)}`);
      } else if (cacheHeader === 'COOLDOWN') {
        showToast(`已是最新数据 · ${fmtBeijing(payload.generatedAt)}`);
      } else {
        showToast(`已刷新最新数据 · ${fmtBeijing(payload.generatedAt)}`);
      }
    }
  } catch (err) {
    if (!state.data) {
      clearSkeletons();
      setStatus('error', '加载失败');
      showToast(`数据加载失败：${err.message || err}，请稍后刷新重试`);
    } else if (manual || !auto) {
      showToast(`刷新失败：${err.message || err}，当前展示上次数据`);
      setStatus('warn', '刷新失败 · 展示上次数据', '刷新失败');
    }
    nextDelayOverride = MIN_RETRY_DELAY_MS;
  } finally {
    state.loading = false;
    refreshBtn.disabled = false;
    refreshBtn.classList.remove('spinning');
    scheduleNextRefresh(nextDelayOverride);
  }
}

function handleBecameVisible() {
  if (document.hidden) {
    stopBackgroundTimers();
    return;
  }
  pullOrders();
  startSyncPull();
  // 切回前台时：若数据已过 10 分钟或尚未拿到服务端新鲜快照，立即按需拉取；否则只续上剩余计时
  if (!state.data || state.fromCache || getDataAgeMs() >= AUTO_REFRESH_MS) {
    loadData({ auto: true });
  } else {
    scheduleNextRefresh();
  }
}

/* ---------- 启动 ---------- */

showSkeletons();

const cached = loadCache();
if (cached) applyPayload(cached, { fromCache: true });

if (!document.hidden) {
  loadData();
  pullOrders();
  startSyncPull();
}

refreshBtn.addEventListener('click', () => loadData({ manual: true }));

// 仅在页面可见（打开停留）时每 10 分钟自动更新；切后台、锁屏或关闭页面后立即停更零消耗
document.addEventListener('visibilitychange', handleBecameVisible);
window.addEventListener('pagehide', stopBackgroundTimers);
window.addEventListener('pageshow', (e) => {
  if (e.persisted) handleBecameVisible();
});

for (const grid of Object.values(grids)) setupGridDnd(grid);
for (const grid of Object.values(pinnedGrids)) setupPinnedDnd(grid);
applyIndustryView();

// 概览页「行业表现」三档周期切换（日 / 5日 / 20日）
const ovIndPeriodEl = document.getElementById('ov-ind-period');
if (ovIndPeriodEl) {
  ovIndPeriodEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-ind-period]');
    if (!btn) return;
    ovIndPeriod = btn.dataset.indPeriod;
    ovIndPeriodEl.querySelectorAll('.ov-seg-btn').forEach((b) =>
      b.classList.toggle('active', b === btn)
    );
    if (state.data) renderOverviewIndustries(state.data.industries);
  });
}

// 行业页工具条：周期、排序、大类筛选
const indPeriodCtrl = document.getElementById('ind-period-ctrl');
if (indPeriodCtrl) {
  indPeriodCtrl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-period]');
    if (!btn) return;
    indPeriod = btn.dataset.period;
    indPeriodCtrl.querySelectorAll('.ind-seg-btn').forEach((b) =>
      b.classList.toggle('active', b === btn)
    );
    refreshCnIndustryCards();
  });
}

const indSortCtrl = document.getElementById('ind-sort-ctrl');
if (indSortCtrl) {
  indSortCtrl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-sort]');
    if (!btn) return;
    indSort = btn.dataset.sort;
    indSortCtrl.querySelectorAll('.ind-seg-btn').forEach((b) =>
      b.classList.toggle('active', b === btn)
    );
    applyIndustryView();
  });
}

const indGroupCtrl = document.getElementById('ind-group-ctrl');
if (indGroupCtrl) {
  indGroupCtrl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-sgroup]');
    if (!btn) return;
    indGroup = btn.dataset.sgroup;
    indGroupCtrl.querySelectorAll('.ind-group-pill').forEach((b) =>
      b.classList.toggle('active', b === btn)
    );
    applyIndustryView();
  });
}

// 注册 Service Worker：满足 Chrome「安装为应用」的条件，并提供离线兜底
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}
