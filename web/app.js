'use strict';

/* EconRadar 网页版
   数据由 Cloudflare Pages Functions（/api/data）实时按需抓取：
   - 手机或 Mac 网页打开 / 切回前台时立即实时刷新（期间明确展示「刷新中…」，完成显示最新时间，失败明确提示）；
   - 仅当页面保持前台可见停留满 10 分钟后，才每隔 10 分钟自动刷新一次；切后台或关闭即停零请求。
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

// 置顶区：仅市场页保留置顶区；行业页改用单卡一键「放在首位」
const pinnedGrids = {
  market: document.getElementById('grid-pinned-market'),
};
const pinnedSections = {
  market: document.getElementById('pinned-market'),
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
const topbarEl = document.querySelector('.topbar');
const dataStatusEl = document.getElementById('data-status');
const updateTimeEl = document.getElementById('update-time');
const statusDot = document.getElementById('status-dot');
const refreshBtn = document.getElementById('refresh-btn');
const refreshLabelEl = refreshBtn.querySelector('.refresh-label');
const toastEl = document.getElementById('toast');

const APP_VERSION = '20261226a';
const VERSION_RELOAD_KEY = 'econradar-reloaded-ver';
const RELOAD_PAGE_KEY = 'econradar-reload-page';
const VERSION_CHECK_GAP_MS = 30 * 1000;
const CACHE_KEY = 'econradar-web-latest-v1';
const ORDER_PREFIX = 'econradar-web-card-order:';
const PIN_KEY = 'econradar-web-pinned-v1';
const DATA_API_URL = 'https://econradar-sync.pages.dev/api/data';
const DIRECT_FETCH_TIMEOUT_MS = 5000;
const STAGE_TIMEOUTS_FAST = [7500, 9500, 11500];
const STAGE_TIMEOUTS_IND_FULL = [15000, 17000];
const FALLBACK_FETCH_TIMEOUT_MS = 6000;
const COLD_FALLBACK_DELAY_MS = 2500;
const DIRECT_MACRO_FRESH_MS = 30 * 60 * 1000;
const STAY_REFRESH_MS = 10 * 60 * 1000;
const RESUME_MIN_GAP_MS = 5 * 1000;
const STALE_INFLIGHT_MS = 14 * 1000;
const EXPECTED_CN_INDUSTRY_COUNT = 38;

// 跨设备排序同步：Cloudflare Pages Functions + KV，固定共享 key
const SYNC_URL = 'https://econradar-sync.pages.dev/api/order';
const SYNC_TIME_KEY = 'econradar-web-order-updated-at';
const SYNC_PULL_MS = 30 * 1000;

let state = {
  data: null,
  loading: false,
  retrying: false,
  fromCache: false,
  fallbackOnly: false,
  statusKind: 'syncing', // 'syncing' | 'live' | 'partial' | 'error' | 'cache'
  lastError: '',
  lastRefreshOkAt: 0,
  stagesDone: 0,
  stagesTotal: 0,
  failedStages: [], // 本轮最终失败的 stage key 列表，供点击状态栏精准局部重试
  directMacroOkAt: 0,
};
let activeRequestSeq = 0;
let activeFetchController = null;
let activeFetchStartedAt = 0;
let initialSyncTimer = null;
let indPeriod = '1d';
let indSort = 'custom';
let indGroup = 'all';
let marketGroup = 'all';
let ovIndPeriod = '1d';
let ovFfRange = 'today';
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
  btn.addEventListener('click', () => {
    if (btn.dataset.jumpMgroup) setMarketGroup(btn.dataset.jumpMgroup);
    switchPage(btn.dataset.jumpPage, { historyMode: 'push' });
  });
});

// 若刚因发现新版本自动热重载回来，留在原页签；普通首次打开固定进「概览」，建立初始历史栈基准
let reloadRestorePage = '';
try {
  reloadRestorePage = sessionStorage.getItem(RELOAD_PAGE_KEY) || '';
  if (reloadRestorePage) sessionStorage.removeItem(RELOAD_PAGE_KEY);
} catch (_) { /* 忽略隐私模式限制 */ }
switchPage(pages[reloadRestorePage] ? reloadRestorePage : 'overview', { historyMode: 'replace' });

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

/** 数据快照时间 -> 北京时间 "HH:mm:ss"（手动刷新完成提示用） */
function fmtBeijingClockSec(iso) {
  if (!iso) return '--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--';
  return d.toLocaleTimeString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function fmtBeijingDayKey(isoOrMs) {
  if (isoOrMs == null) return '';
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
}

/** 同北京时间自然日只显示 "HH:mm"，跨日补日期 "MM-DD HH:mm"，避免昨日旧数据误看作今日 */
function fmtDisplayTime(iso) {
  if (!iso) return '--';
  return fmtBeijingDayKey(iso) === fmtBeijingDayKey(Date.now())
    ? fmtBeijingClock(iso)
    : fmtBeijing(iso);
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
    // 手机端状态文案更短，跨断点时按当前实时状态重新生成
    renderStatus();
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

const IND_GROUP_ORDER_ID = 'ind-group-ctrl';
const MARKET_GROUP_ORDER_ID = 'market-group-ctrl';

function getMarketGroupOrder() {
  const ctrl = document.getElementById(MARKET_GROUP_ORDER_ID);
  if (!ctrl) return [];
  return Array.from(ctrl.querySelectorAll('.market-group-pill:not([data-mgroup="all"])'))
    .map((btn) => btn.dataset.mgroup)
    .filter(Boolean);
}

/** 同步下方子板块 DOM 排列，使「全部」视图下的板块顺序与标签顺序一致 */
function syncMarketSectionsOrder() {
  const container = document.getElementById('market-sections');
  if (!container) return;
  const order = getMarketGroupOrder();
  if (!order.length) return;
  const byKey = new Map(
    Array.from(container.querySelectorAll(':scope > section.group[data-mgroup]')).map((sec) => [
      sec.dataset.mgroup,
      sec,
    ])
  );
  for (const key of order) {
    const sec = byKey.get(key);
    if (sec) container.appendChild(sec);
  }
  for (const [key, sec] of byKey.entries()) {
    if (!order.includes(key)) container.appendChild(sec);
  }
}

function saveMarketGroupOrder() {
  try {
    const order = getMarketGroupOrder();
    if (!order.length) return;
    localStorage.setItem(`${ORDER_PREFIX}${MARKET_GROUP_ORDER_ID}`, JSON.stringify(order));
    syncMarketSectionsOrder();
    queueSync();
  } catch (_) { /* 忽略持久化失败 */ }
}

function applyMarketGroupOrder() {
  const ctrl = document.getElementById(MARKET_GROUP_ORDER_ID);
  if (!ctrl) return;
  let saved = [];
  try {
    saved = JSON.parse(localStorage.getItem(`${ORDER_PREFIX}${MARKET_GROUP_ORDER_ID}`) || '[]');
  } catch (_) {
    saved = [];
  }
  if (Array.isArray(saved) && saved.length) {
    const allBtn = ctrl.querySelector('.market-group-pill[data-mgroup="all"]');
    if (allBtn && ctrl.firstElementChild !== allBtn) {
      ctrl.insertBefore(allBtn, ctrl.firstElementChild);
    }
    const byKey = new Map(
      Array.from(ctrl.querySelectorAll('.market-group-pill:not([data-mgroup="all"])')).map((btn) => [
        btn.dataset.mgroup,
        btn,
      ])
    );
    for (const key of saved) {
      const btn = byKey.get(key);
      if (btn) ctrl.appendChild(btn);
    }
    for (const [key, btn] of byKey.entries()) {
      if (!saved.includes(key)) ctrl.appendChild(btn);
    }
  }
  syncMarketSectionsOrder();
}

function getIndustryGroupOrder() {
  const ctrl = document.getElementById(IND_GROUP_ORDER_ID);
  if (!ctrl) return [];
  return Array.from(ctrl.querySelectorAll('.ind-group-pill:not([data-sgroup="all"])'))
    .map((btn) => btn.dataset.sgroup)
    .filter(Boolean);
}

function saveIndustryGroupOrder() {
  try {
    const order = getIndustryGroupOrder();
    if (!order.length) return;
    localStorage.setItem(`${ORDER_PREFIX}${IND_GROUP_ORDER_ID}`, JSON.stringify(order));
    queueSync();
  } catch (_) { /* 忽略持久化失败 */ }
}

function applyIndustryGroupOrder() {
  const ctrl = document.getElementById(IND_GROUP_ORDER_ID);
  if (!ctrl) return;
  let saved = [];
  try {
    saved = JSON.parse(localStorage.getItem(`${ORDER_PREFIX}${IND_GROUP_ORDER_ID}`) || '[]');
  } catch (_) {
    saved = [];
  }
  if (!Array.isArray(saved) || !saved.length) return;

  const allBtn = ctrl.querySelector('.ind-group-pill[data-sgroup="all"]');
  if (allBtn && ctrl.firstElementChild !== allBtn) {
    ctrl.insertBefore(allBtn, ctrl.firstElementChild);
  }
  const byKey = new Map(
    Array.from(ctrl.querySelectorAll('.ind-group-pill:not([data-sgroup="all"])')).map((btn) => [
      btn.dataset.sgroup,
      btn,
    ])
  );
  for (const key of saved) {
    const btn = byKey.get(key);
    if (btn) ctrl.appendChild(btn);
  }
  for (const [key, btn] of byKey.entries()) {
    if (!saved.includes(key)) ctrl.appendChild(btn);
  }
}

/** 仅自动涨跌排行时锁定手动排序；自定义模式下「全部」与任意分类标签内均可拖拽与置首 */
function isCnIndexSortLocked() {
  return indSort !== 'custom';
}

/** 收集当前所有板块的卡片与分类标签顺序（中证行业处于自动排行时保持已存自定义顺序，不污染跨设备 KV） */
function collectOrders() {
  const orders = {};
  for (const grid of Object.values(grids)) {
    if (grid === grids.cnIndex && isCnIndexSortLocked()) {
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
  const groupOrder = getIndustryGroupOrder();
  if (groupOrder.length) orders[IND_GROUP_ORDER_ID] = groupOrder;
  const marketGroupOrder = getMarketGroupOrder();
  if (marketGroupOrder.length) orders[MARKET_GROUP_ORDER_ID] = marketGroupOrder;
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
    applyIndustryGroupOrder();
    applyMarketGroupOrder();
    applyPins();
    applyMarketView();
    applyIndustryView();
    updateMoveFirstButtons();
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
    const count = grid.querySelectorAll('.card:not(.skeleton):not([hidden])').length;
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
  if (page === 'market') applyMarketView();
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
    draggable: '.card:not(.skeleton):not([hidden])',
    filter: '.pin, .card-move-first',
    preventOnFilter: false,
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
      updateMoveFirstButtons();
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
  // 去掉置顶区与板块标题里的角标和图例文本
  const clone = title.cloneNode(true);
  clone.querySelectorAll('.pinned-count, .section-hint, .section-count').forEach((el) => el.remove());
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

function firstVisibleCardOfGrid(grid) {
  return grid ? grid.querySelector('.card:not(.skeleton):not([hidden])') : null;
}

/** 同步行业卡片右上角「放在首位」按钮的当前状态（首位禁用 / 自动排行提示） */
function updateMoveFirstButtons() {
  const lockedCn = isCnIndexSortLocked();
  for (const grid of [grids.cnIndex, grids.usIndustry]) {
    if (!grid) continue;
    const firstVisible = firstVisibleCardOfGrid(grid);
    const isLocked = grid === grids.cnIndex && lockedCn;
    grid.querySelectorAll('.card:not(.skeleton)').forEach((card) => {
      const btn = card.querySelector('.card-move-first');
      if (!btn) return;
      const isFirst = !isLocked && firstVisible === card;
      btn.classList.toggle('is-first', isFirst);
      btn.classList.toggle('is-locked', isLocked);
      btn.setAttribute('aria-disabled', String(isFirst));
      btn.title = isLocked ? '切回自定义可调整顺序' : isFirst ? '已在首位' : '放在首位';
    });
  }
}

/** 将卡片移动到其当前所在板块（或当前行业分类标签）首位并持久化同步 */
function moveCardToFirst(card) {
  const grid = card.parentElement;
  if (!grid || !ALL_SORTABLE_GRIDS.has(grid)) return;
  if (grid === grids.usmacro && card.classList.contains('no-data')) return;
  if (grid === grids.cnIndex && isCnIndexSortLocked()) {
    showToast('当前为自动排行模式，切回「自定义」即可调整顺序');
    return;
  }

  const firstCard = firstVisibleCardOfGrid(grid);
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

  updateMoveFirstButtons();
  refitAllTitles();
  refitAllPills();
  flashMovedCard(card);

  const name = card.querySelector('.card-title .name')?.textContent?.trim() || card.dataset.code;
  const scope =
    grid === grids.cnIndex && indGroup !== 'all'
      ? IND_GROUP_BASE_LABELS[indGroup] || sectionNameOfGrid(grid)
      : sectionNameOfGrid(grid);
  showToast(`已将「${name}」放在「${scope}」首位`);
}

function openContextMenu(card, clientX, clientY) {
  const grid = card.parentElement;
  if (!grid || !ALL_SORTABLE_GRIDS.has(grid)) return;

  closeContextMenu();
  const menu = ensureContextMenu();
  ctxTargetCard = card;
  card.classList.add('context-active');

  const firstCard = firstVisibleCardOfGrid(grid);
  const isNoDataMacro = grid === grids.usmacro && card.classList.contains('no-data');
  const isLockedCnInd = grid === grids.cnIndex && isCnIndexSortLocked();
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
  if (period === '1w' || period === '5d') return item.weekPct != null ? Number(item.weekPct) : null;
  if (period === '1m' || period === '20d') return item.monthPct != null ? Number(item.monthPct) : null;
  return item.changePct != null ? Number(item.changePct) : null;
}

function buildMiniSparkSvg(series, weekAnchorIdx = -1) {
  if (!Array.isArray(series) || series.length < 2) return '';
  const vals = series.map(Number).filter(Number.isFinite);
  if (vals.length < 2) return '';
  const W = 80;
  const H = 26;
  const px = 3.5;
  const py = 4;
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const isFlat = max === min;
  const span = max - min || 1;
  const pts = vals.map((v, i) => [
    px + (i / (vals.length - 1)) * (W - px * 2),
    isFlat ? H / 2 : H - py - ((v - min) / span) * (H - py * 2),
  ]);
  const lineD = pts
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`)
    .join(' ');
  const areaD = `${lineD} L${pts[pts.length - 1][0].toFixed(1)},${H} L${pts[0][0].toFixed(1)},${H} Z`;
  const first = pts[0];
  const baseY = first[1].toFixed(1);
  const last = pts[pts.length - 1];
  const hasWeekMark =
    Number.isInteger(weekAnchorIdx) && weekAnchorIdx > 0 && weekAnchorIdx < pts.length - 1;
  const weekPt = hasWeekMark ? pts[weekAnchorIdx] : null;
  const color = 'var(--text)';
  return (
    `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" aria-hidden="true">` +
    `<path d="${areaD}" fill="${color}" fill-opacity="0.06"/>` +
    `<line x1="${px}" y1="${baseY}" x2="${W - px}" y2="${baseY}" stroke="var(--text-dim)" stroke-opacity="0.72" stroke-width="0.95" stroke-dasharray="2.2,2.2"/>` +
    `<path d="${lineD}" fill="none" stroke="${color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<circle cx="${first[0].toFixed(1)}" cy="${first[1].toFixed(1)}" r="2.35" fill="var(--spark-start)" stroke="var(--card)" stroke-width="0.9"/>` +
    (weekPt
      ? `<circle cx="${weekPt[0].toFixed(1)}" cy="${weekPt[1].toFixed(1)}" r="2.35" fill="var(--accent)" stroke="var(--card)" stroke-width="0.9"/>`
      : '') +
    `<circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="2.35" fill="${color}" stroke="var(--card)" stroke-width="0.9"/>` +
    '</svg>'
  );
}

/** 无论当前选中今日 / 1周 / 1月，均统一绘制完整1月曲线，并标出起点、1周锚点与终点 */
function getIndustrySparkMeta(item) {
  const rawSeries = Array.isArray(item.series) ? item.series : [];
  const rawDates = Array.isArray(item.seriesDates) ? item.seriesDates : [];
  const pairs = [];
  for (let i = 0; i < rawSeries.length; i += 1) {
    const v = Number(rawSeries[i]);
    if (Number.isFinite(v)) pairs.push({ v, d: rawDates[i] || '' });
  }
  const series = pairs.map((p) => p.v);
  const dates = pairs.map((p) => p.d);

  const weekLen =
    Number.isInteger(item.weekSeriesLen) && item.weekSeriesLen >= 2 ? item.weekSeriesLen : 6;
  const weekAnchorIdx =
    pairs.length > weekLen ? pairs.length - weekLen : pairs.length > 2 ? 1 : -1;

  const rawMonthPct = item.monthPct;
  let monthPct =
    rawMonthPct != null && Number.isFinite(Number(rawMonthPct)) ? Number(rawMonthPct) : null;
  if (monthPct == null && series.length >= 2 && series[0] > 0) {
    monthPct = ((series[series.length - 1] - series[0]) / series[0]) * 100;
  }
  const rawWeekPct = item.weekPct;
  const weekPct =
    rawWeekPct != null && Number.isFinite(Number(rawWeekPct)) ? Number(rawWeekPct) : null;

  const firstDate = dates[0] || '';
  const lastDate = dates[dates.length - 1] || '';
  const dateRange = firstDate && lastDate ? `（${firstDate} → ${lastDate}）` : '';
  const monthStr = monthPct != null ? fmtSigned(monthPct, '%', 2) : '--';
  const ptRange =
    series.length >= 2
      ? `，${fmtPrice(series[0])} → ${fmtPrice(series[series.length - 1])}`
      : '';
  const weekInfo =
    weekAnchorIdx > 0 && weekAnchorIdx < pairs.length - 1
      ? `｜1周起点 ${dates[weekAnchorIdx] || ''}${weekPct != null ? `：${fmtSigned(weekPct, '%', 2)}` : ''}`
      : '';
  const title = `1月走势${dateRange}：${monthStr}${ptRange}${weekInfo}（灰点 1月起点/虚线 · 蓝点 1周起点 · 黑点 最新终点）`;
  return { series, weekAnchorIdx, title };
}

function getIndustrySubRows(item, period) {
  if (period === '1w' || period === '5d') {
    return [
      { label: '今日', val: item.changePct },
      { label: '1月', val: item.monthPct },
    ];
  }
  if (period === '1m' || period === '20d') {
    return [
      { label: '今日', val: item.changePct },
      { label: '1周', val: item.weekPct },
    ];
  }
  return [
    { label: '1周', val: item.weekPct },
    { label: '1月', val: item.monthPct },
  ];
}

function createCard(item) {
  const card = document.createElement('div');
  card.className = 'card loading';
  const valueFirst = item.group === 'usmacro';
  const isCnInd = item.group === 'cnIndex';
  const isIndustryCard = isCnInd || item.group === 'usIndustry';
  if (valueFirst) card.classList.add('card-value-first');
  if (isCnInd) card.classList.add('card-cn-industry');
  card.dataset.code = item.code;
  if (item.sectorGroup) card.dataset.sgroup = item.sectorGroup;

  const title = document.createElement('div');
  title.className = 'card-title';
  // 行业页卡片取消置顶，直接提供一键「放在首位」按钮；市场页保留置顶图钉
  const actionBtnHtml = isIndustryCard
    ? '<span class="card-move-first" role="button" tabindex="0" title="放在首位" aria-label="放在首位">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M5 5h14"/>' +
      '<path d="M12 19V9"/>' +
      '<polyline points="7 14 12 9 17 14"/>' +
      '</svg></span>'
    : '<span class="pin" role="button" tabindex="0" title="置顶" aria-pressed="false">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M12 17v5"/>' +
      '<path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>' +
      '</svg></span>';
  title.innerHTML =
    '<a class="name" target="_blank" rel="noopener noreferrer" draggable="false"></a>' +
    actionBtnHtml +
    '<span class="grip" title="按住拖动卡片">⠿</span>';
  applyTitle(title, item.name);
  if (isIndustryCard) {
    const moveBtn = title.querySelector('.card-move-first');
    moveBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      moveCardToFirst(card);
    });
    moveBtn.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      moveCardToFirst(card);
    });
  } else {
    const pinBtn = title.querySelector('.pin');
    pinBtn.addEventListener('click', () => togglePin(card));
    pinBtn.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      togglePin(card);
    });
  }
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
    const body = document.createElement('div');
    body.className = 'card-ind-body';

    const left = document.createElement('div');
    left.className = 'card-ind-left';
    row.appendChild(pill);
    left.appendChild(row);
    left.appendChild(price);

    const right = document.createElement('div');
    right.className = 'card-ind-right';
    const spark = document.createElement('div');
    spark.className = 'card-spark';
    const subs = document.createElement('div');
    subs.className = 'card-ind-subs';
    right.appendChild(spark);
    right.appendChild(subs);

    body.appendChild(left);
    body.appendChild(right);
    card.appendChild(body);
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
  const indSubsEl = card.querySelector('.card-ind-subs');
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
    if (sparkEl) {
      sparkEl.innerHTML = '';
      sparkEl.removeAttribute('title');
    }
    if (indSubsEl) {
      indSubsEl.innerHTML = '';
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

  // 中证行业/主题：按所选周期（今日 / 1周 / 1月）展示主涨跌、黑色1月走势线（含起点/1周/最新三点）及下方两行同色跨周期涨跌幅
  if (item.group === 'cnIndex') {
    const pct = getIndustryPeriodVal(item, indPeriod);
    const showVal = pct != null ? pct : Number(item.changePct);
    const dir = directionOf(showVal);
    pillEl.className = `pill ${dir}`;
    pillEl.textContent = Number.isFinite(showVal) ? fmtSigned(showVal, '%', 2) : '--';
    priceEl.textContent = fmtPrice(item.price);
    priceEl.className = 'card-price';

    if (sparkEl) {
      const sparkMeta = getIndustrySparkMeta(item);
      sparkEl.innerHTML = buildMiniSparkSvg(sparkMeta.series, sparkMeta.weekAnchorIdx);
      if (sparkMeta.series.length >= 2) {
        sparkEl.title = sparkMeta.title;
      } else {
        sparkEl.removeAttribute('title');
      }
    }

    if (indSubsEl) {
      indSubsEl.innerHTML = '';
      for (const entry of getIndustrySubRows(item, indPeriod)) {
        const hasVal = entry.val != null && Number.isFinite(Number(entry.val));
        const num = hasVal ? Number(entry.val) : null;
        const valDir = hasVal ? directionOf(num) : 'flat';

        const rowEl = document.createElement('div');
        rowEl.className = `card-ind-sub-row ${valDir}`;

        const valEl = document.createElement('span');
        valEl.className = 'card-ind-sub-val';
        valEl.textContent = hasVal ? fmtSigned(num, '%', 2) : '--';

        const labelEl = document.createElement('span');
        labelEl.className = 'card-ind-sub-label';
        labelEl.textContent = entry.label;

        rowEl.append(valEl, labelEl);
        indSubsEl.appendChild(rowEl);
      }
    }

    timeEl.textContent = String(item.time || '').replace(/^\d{4}-/, '');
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
      // 仅对仍有置顶区的页面保留已置顶卡片，无置顶区（行业页）则归位原网格
      const isPinnedInSection =
        Boolean(pinnedGrids[pageOfHomeGrid(target)]) && pinnedCodes.includes(item.code);
      if (!isPinnedInSection && existing.parentElement !== target) {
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
  updateMarketGroupBadges();
  applyMarketView();
  updateIndustryGroupBadges();
  applyIndustryView();
}

/** 分阶段局部增量渲染：仅更新已到达分组的卡片，不删其他尚未到达分组的卡片与骨架屏 */
function upsertGroupCards(groupKeys) {
  if (!state.data) return;
  const targetGroups = new Set(groupKeys);
  const subset = collectItems(state.data).filter((it) => targetGroups.has(it.group));
  if (!subset.length) return;

  const activeByGroup = new Map();
  for (const g of targetGroups) activeByGroup.set(g, new Set());
  for (const item of subset) {
    if (activeByGroup.has(item.group)) activeByGroup.get(item.group).add(item.code);
  }

  // 仅清理本次有完整新数据到达的分组内已下线旧卡，绝不误伤其他未到达分组
  for (const [code, card] of cardMap.entries()) {
    const home = card._homeGrid;
    const gEntry = Object.entries(grids).find(([, el]) => el === home);
    const gKey = gEntry && gEntry[0];
    if (gKey && activeByGroup.has(gKey) && activeByGroup.get(gKey).size > 0 && !activeByGroup.get(gKey).has(code)) {
      card.remove();
      cardMap.delete(code);
    }
  }

  for (const gKey of targetGroups) {
    const grid = grids[gKey];
    if (grid && activeByGroup.get(gKey).size > 0) {
      grid.querySelectorAll('.card.skeleton').forEach((el) => el.remove());
    }
  }

  for (const item of subset) {
    const target = grids[item.group];
    if (!target) continue;
    let card = cardMap.get(item.code);
    if (!card) {
      card = createCard(item);
      card._homeGrid = target;
      cardMap.set(item.code, card);
      target.appendChild(card);
    } else {
      card._homeGrid = target;
      const isPinnedInSection =
        Boolean(pinnedGrids[pageOfHomeGrid(target)]) && pinnedCodes.includes(item.code);
      if (!isPinnedInSection && card.parentElement !== target) {
        target.appendChild(card);
      }
    }
    updateCard(card, item);
  }

  for (const gKey of targetGroups) {
    if (grids[gKey]) applySavedOrder(grids[gKey]);
  }
  applyDataOrder(subset);
  applyPins();
  if (targetGroups.has('usmacro')) reorderUsMacroGrid();
  updateMarketGroupBadges();
  applyMarketView();
  updateIndustryGroupBadges();
  applyIndustryView();
  refitAllTitles();
  refitAllPills();
}

const MARKET_GROUP_BASE_LABELS = {
  all: '全部',
  cn: '国内指数',
  global: '全球指数',
  bond: '债券市场',
  commodity: '大宗商品',
  usmacro: '美国宏观',
};

const PILL_GRIP_SVG =
  '<svg class="pill-grip" viewBox="0 0 8 12" fill="currentColor" aria-hidden="true">' +
  '<circle cx="2" cy="2" r="1.15"/><circle cx="6" cy="2" r="1.15"/>' +
  '<circle cx="2" cy="6" r="1.15"/><circle cx="6" cy="6" r="1.15"/>' +
  '<circle cx="2" cy="10" r="1.15"/><circle cx="6" cy="10" r="1.15"/>' +
  '</svg>';

function updateMarketGroupBadges() {
  const ctrl = document.getElementById(MARKET_GROUP_ORDER_ID);
  if (!ctrl || !state.data) return;
  const marketKeys = new Set(PAGE_GRIDS.market);
  const marketItems = collectItems(state.data).filter((it) => marketKeys.has(it.group));
  const counts = { all: marketItems.length };
  for (const it of marketItems) {
    counts[it.group] = (counts[it.group] || 0) + 1;
  }
  ctrl.querySelectorAll('.market-group-pill').forEach((btn) => {
    const key = btn.dataset.mgroup;
    const base = MARKET_GROUP_BASE_LABELS[key] || key;
    const n = counts[key] || 0;
    const gripHtml = key === 'all' ? '' : PILL_GRIP_SVG;
    btn.innerHTML = n
      ? `${gripHtml}<span class="market-group-name">${base}</span><span class="market-group-num">${n}</span>`
      : `${gripHtml}<span class="market-group-name">${base}</span>`;
  });
}

function setMarketGroup(group) {
  const next = group === 'all' || PAGE_GRIDS.market.includes(group) ? group : 'all';
  marketGroup = next;
  const ctrl = document.getElementById(MARKET_GROUP_ORDER_ID);
  if (ctrl) {
    ctrl.querySelectorAll('.market-group-pill').forEach((btn) => {
      const active = btn.dataset.mgroup === next;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }
  applyMarketView();
  refitAllTitles();
  refitAllPills();
}

function applyMarketView() {
  // 1. 置顶区：单板块视图下仅展示属于当前子板块的已置顶卡片，无则自动隐藏
  const pinnedGrid = pinnedGrids.market;
  if (pinnedGrid) {
    pinnedGrid.querySelectorAll('.card:not(.skeleton)').forEach((card) => {
      card.hidden = marketGroup !== 'all' && card._homeGrid !== grids[marketGroup];
    });
  }
  updatePinnedSections();

  // 2. 子板块显隐与数量角标（全部卡片均已置顶离开本网格时，避免留空标题）
  const container = document.getElementById('market-sections');
  if (container) {
    const hasLoadedData = Boolean(state.data);
    container.querySelectorAll(':scope > section.group[data-mgroup]').forEach((sec) => {
      const key = sec.dataset.mgroup;
      const grid = grids[key];
      const realCount = grid ? grid.querySelectorAll('.card:not(.skeleton)').length : 0;
      const countEl = sec.querySelector(`[data-mgroup-count="${key}"]`);
      if (countEl) countEl.textContent = realCount ? `${realCount} 项` : '';

      const matchGroup = marketGroup === 'all' || key === marketGroup;
      const emptyAfterLoad = hasLoadedData && realCount === 0;
      sec.hidden = !matchGroup || emptyAfterLoad;
    });
  }
}

const IND_GROUP_BASE_LABELS = {
  all: '全部',
  tech: '科技通信',
  mfg: '高端制造',
  cons: '大消费',
  med: '医药医疗',
  mat: '能源材料',
  fin: '金融地产',
  util: '公用服务',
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
    btn.innerHTML = n
      ? `<span class="ind-group-name">${base}</span><span class="ind-group-num">${n}</span>`
      : `<span class="ind-group-name">${base}</span>`;
  });
}

function applyIndustryView() {
  const grid = grids.cnIndex;
  if (!grid) return;
  const cards = Array.from(grid.querySelectorAll('.card:not(.skeleton)'));
  const locked = isCnIndexSortLocked();

  grid.classList.toggle('dnd-locked', locked);
  if (cnIndexSortable) cnIndexSortable.option('disabled', locked);

  // 1. 分组显隐（自定义模式下选中任意标签页仍可自由拖拽与一键置首）
  let visibleCount = 0;
  for (const card of cards) {
    const match = indGroup === 'all' || card.dataset.sgroup === indGroup;
    card.hidden = !match;
    if (match) visibleCount += 1;
  }

  // 2. 排序：自定义模式恢复保存/数据顺序；排行模式按当前周期涨跌幅临时重排 DOM（不写 KV）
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

  const hintEl = document.getElementById('cn-spark-hint');
  if (hintEl) {
    hintEl.innerHTML =
      '1月曲线' +
      '<span class="hint-sep" aria-hidden="true">·</span>' +
      '<span class="hint-item"><span class="hint-dot hint-dot-start" aria-hidden="true"></span>起点</span>' +
      '<span class="hint-item"><span class="hint-dot hint-dot-week" aria-hidden="true"></span>1周</span>' +
      '<span class="hint-item"><span class="hint-dot hint-dot-end" aria-hidden="true"></span>最新</span>';
  }

  const countEl = document.getElementById('cn-index-count');
  if (countEl && cards.length) {
    countEl.textContent =
      indGroup === 'all' ? `${cards.length} 项` : `${visibleCount} / ${cards.length} 项`;
  }

  // 美国行业（费城半导体）不属于中证体系，仅在「全部」视图底部展示作参考
  const usSection = document.getElementById('section-us-industry');
  if (usSection) usSection.hidden = indGroup !== 'all';

  updateMoveFirstButtons();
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

function showToast(message) {
  toastEl.textContent = message;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 4500);
}

const STAGE_LABELS = {
  bondsMacro: { full: '债券与宏观', short: '债券' },
  core: { full: '核心指数', short: '指数' },
  fundflow: { full: '资金流向', short: '资金' },
  industries: { full: '行业指数', short: '行业' },
};

function getFailedStageNames(short = false) {
  return (state.failedStages || []).map((k) => {
    const spec = STAGE_LABELS[k];
    return spec ? (short ? spec.short : spec.full) : k;
  });
}

function getDisplayTimestampIso() {
  const data = state.data;
  if (!data) return '';
  const coreFailed =
    (state.failedStages && state.failedStages.includes('core')) ||
    (data.sourceStatus && data.sourceStatus.indices && data.sourceStatus.indices.ok === false);
  if (coreFailed && data.indicesUpdatedAt) {
    return data.indicesUpdatedAt;
  }
  return data.generatedAt || data.indicesUpdatedAt || '';
}

/** 统一从当前状态渲染顶栏进度条、状态点、文案、按钮与可点击局部重试交互 */
function renderStatus() {
  const compact = isCompactView();
  const tsIso = getDisplayTimestampIso();
  const stamp = tsIso ? fmtDisplayTime(tsIso) : '';

  if (topbarEl) topbarEl.classList.toggle('is-refreshing', state.loading);
  refreshBtn.disabled = state.loading;
  refreshBtn.classList.toggle('spinning', state.loading);
  if (refreshLabelEl) {
    refreshLabelEl.textContent = state.loading ? '刷新中' : '刷新';
  }

  if (state.loading) {
    const hasProgress = state.stagesTotal > 1 && state.stagesDone > 0;
    const label = hasProgress
      ? `更新中 ${state.stagesDone}/${state.stagesTotal}`
      : '刷新中…';
    dataStatusEl.className = 'data-status is-syncing';
    dataStatusEl.removeAttribute('role');
    dataStatusEl.removeAttribute('tabindex');
    statusDot.className = 'status-dot syncing';
    updateTimeEl.textContent = compact
      ? label
      : stamp
        ? `${label} · 当前 ${stamp}`
        : label;
    dataStatusEl.title = stamp
      ? `正在分阶段获取最新数据（${state.stagesDone}/${state.stagesTotal || 4}），已到板块优先更新`
      : '正在分阶段获取最新实时数据…';
    return;
  }

  if (state.statusKind === 'error') {
    dataStatusEl.className = 'data-status is-error';
    dataStatusEl.setAttribute('role', 'button');
    dataStatusEl.setAttribute('tabindex', '0');
    statusDot.className = 'status-dot error';
    if (stamp) {
      if (state.fallbackOnly) {
        updateTimeEl.textContent = compact
          ? `刷新失败 · 旧 ${stamp}`
          : `刷新失败 · 静态旧快照 ${stamp}（点击重试）`;
      } else {
        updateTimeEl.textContent = compact
          ? `刷新失败 · ${stamp}`
          : `刷新失败 · 仍显示 ${stamp}（点击重试）`;
      }
    } else {
      updateTimeEl.textContent = compact ? '刷新失败' : '刷新失败（点击重试）';
    }
    dataStatusEl.title = `刷新失败${state.lastError ? `：${state.lastError}` : ''}，点击立即重试`;
    return;
  }

  if (state.statusKind === 'partial') {
    dataStatusEl.className = 'data-status is-warn';
    dataStatusEl.setAttribute('role', 'button');
    dataStatusEl.setAttribute('tabindex', '0');
    statusDot.className = 'status-dot warn';
    const shortNames = getFailedStageNames(true);
    const fullNames = getFailedStageNames(false);
    const compactFail =
      shortNames.length === 1 ? `${shortNames[0]}未更新` : '部分未更新';
    const desktopFail =
      fullNames.length > 0 ? `${fullNames.join('、')}未更新（点击重试）` : '部分未更新（点击重试）';
    updateTimeEl.textContent = compact
      ? stamp
        ? `${stamp} · ${compactFail}`
        : compactFail
      : stamp
        ? `更新于 ${stamp} · ${desktopFail}`
        : desktopFail;
    dataStatusEl.title = state.lastError
      ? `${state.lastError}（点击仅重试未更新模块）`
      : '部分数据源未更新，已沿用上次数据（点击仅重试未更新模块）';
    return;
  }

  if (state.statusKind === 'live' && stamp) {
    dataStatusEl.className = 'data-status';
    dataStatusEl.removeAttribute('role');
    dataStatusEl.removeAttribute('tabindex');
    statusDot.className = 'status-dot live';
    updateTimeEl.textContent = compact ? `${stamp} 已更新` : `更新于 ${stamp}`;
    dataStatusEl.title = `最近刷新完成：${fmtBeijing(tsIso)}（持续停留满 10 分钟自动刷新）`;
    return;
  }

  // 兜底：后台标签页尚未触发前台刷新时展示本地缓存标记
  dataStatusEl.className = 'data-status';
  dataStatusEl.removeAttribute('role');
  dataStatusEl.removeAttribute('tabindex');
  statusDot.className = 'status-dot';
  updateTimeEl.textContent = stamp
    ? compact
      ? `上次 ${stamp}`
      : `上次数据 · ${stamp}`
    : '等待刷新';
  dataStatusEl.title = '打开或切回页面时将立即刷新最新数据';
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
  let prevTr = null;
  for (const spec of OV_INDEX_LIST) {
    const item = byCode.get(spec.code);
    const tr = document.createElement('tr');
    if (prevRegion && prevRegion !== spec.region) {
      if (prevTr) prevTr.classList.add('ov-group-end');
      tr.classList.add('ov-group-start');
    }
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
    prevTr = tr;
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
  let prevTr = null;
  for (const spec of OV_BOND_LIST) {
    const item = byCode.get(spec.code);
    const valid = item && !item.error;
    const tr = document.createElement('tr');
    if (prevRegion && prevRegion !== spec.region) {
      if (prevTr) prevTr.classList.add('ov-group-end');
      tr.classList.add('ov-group-start');
    }
    prevRegion = spec.region;
    prevTr = tr;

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

const OV_IND_PERIOD_LABEL = { '1d': '今日', '1w': '1周', '1m': '1月' };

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
    const pLab = OV_IND_PERIOD_LABEL[ovIndPeriod] || '今日';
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

const OV_FF_RANGE_LABEL = { today: '今日', '5d': '5日', '10d': '10日' };

function renderOverviewFundFlow(fundflow) {
  const inEl = document.getElementById('ov-ff-in');
  const outEl = document.getElementById('ov-ff-out');
  const subEl = document.getElementById('ov-ff-sub');
  if (!inEl || !outEl) return;

  if (subEl) {
    subEl.textContent = `${OV_FF_RANGE_LABEL[ovFfRange] || '今日'}主力`;
  }

  const bucket = fundflow && fundflow[ovFfRange];
  const inflow = (bucket && Array.isArray(bucket.inflow) ? bucket.inflow : []).slice(0, 3).map((b) => ({
    displayName: b.name,
    fullName: b.name,
    value: Number(b.amount),
    dir: 'up',
  }));
  const outflow = (bucket && Array.isArray(bucket.outflow) ? bucket.outflow : []).slice(0, 3).map((b) => ({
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

/* ---------- 页面底部“今日”交易日标注 ---------- */

const WEEKDAY_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function extractYmdFromTime(timeStr) {
  if (typeof timeStr !== 'string') return '';
  const m = timeStr.match(/(\d{4})[-/](\d{2})[-/](\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
}

function fmtTradeDateWithWeekday(ymd, { short = false } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd || '')) return '';
  const [y, m, d] = ymd.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const datePart = short ? `${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}` : ymd;
  return `${datePart}（${WEEKDAY_CN[dow]}）`;
}

/** 从国内 A 股核心指数（上证优先）提取最新交易所交易日 YYYY-MM-DD */
function resolveCnLiveTradeDate(payload) {
  if (!payload || !Array.isArray(payload.indices)) return '';
  const cnValid = payload.indices.filter((it) => it && it.group === 'cn' && !it.error);
  const sh = cnValid.find((it) => it.code === 'sh000001');
  const shDate = sh ? extractYmdFromTime(sh.time) : '';
  if (shDate) return shDate;
  let latest = '';
  for (const it of cnValid) {
    const d = extractYmdFromTime(it.time);
    if (d && d > latest) latest = d;
  }
  return latest;
}

/** 从中证 38 行业提取收盘交易日 YYYY-MM-DD（优先取多数一致的最新有效日期） */
function resolveCnIndustryTradeDate(payload) {
  if (!payload || !Array.isArray(payload.industries)) return '';
  const counts = new Map();
  for (const it of payload.industries) {
    if (!it || it.group !== 'cnIndex' || it.error) continue;
    const d = extractYmdFromTime(it.time);
    if (d) counts.set(d, (counts.get(d) || 0) + 1);
  }
  let bestDate = '';
  let bestCount = -1;
  for (const [d, c] of counts.entries()) {
    if (c > bestCount || (c === bestCount && d > bestDate)) {
      bestDate = d;
      bestCount = c;
    }
  }
  return bestDate;
}

/** 校验本地是否已完整持有全部 38 个中证行业且共同交易日一致；完整时返回 YYYY-MM-DD，否则返回 "" */
function getCompleteLocalCnTradeDate(payload) {
  if (!payload || !Array.isArray(payload.industries)) return '';
  const cnItems = payload.industries.filter((it) => it && it.group === 'cnIndex');
  if (cnItems.length < EXPECTED_CN_INDUSTRY_COUNT) return '';
  let commonDate = '';
  for (const it of cnItems) {
    if (
      it.error ||
      it.perfMode !== 'calendar' ||
      !Array.isArray(it.series) ||
      it.series.length < 2 ||
      !Number.isInteger(it.weekSeriesLen) ||
      it.weekSeriesLen < 2 ||
      it.weekPct == null ||
      it.monthPct == null
    ) {
      return '';
    }
    const d = extractYmdFromTime(it.time);
    if (!d) return '';
    if (!commonDate) commonDate = d;
    else if (commonDate !== d) return '';
  }
  return commonDate;
}

function setTradingNote(elId, text) {
  const el = document.getElementById(elId);
  if (!el) return;
  if (!text) {
    el.textContent = '';
    el.hidden = true;
    return;
  }
  el.textContent = text;
  el.hidden = false;
}

/** 在「概览」「行业」「资金」三个 Tab 底部标注“今日”对应的实际交易日（含周几） */
function renderTradingDayNotes() {
  const data = state.data;
  if (!data) {
    setTradingNote('ov-trading-day-note', '');
    setTradingNote('ind-trading-day-note', '');
    setTradingNote('ff-trading-day-note', '');
    return;
  }

  const cnDate = resolveCnLiveTradeDate(data);
  const indDate = resolveCnIndustryTradeDate(data);

  // 概览页：当 A 股盘中与中证行业收盘跨日时如实分别标注；周末/休市/盘后同日则简洁一行说明
  if (cnDate && indDate && cnDate !== indDate) {
    setTradingNote(
      'ov-trading-day-note',
      `注：“今日”指 ${fmtTradeDateWithWeekday(cnDate)}，行业收盘为 ${fmtTradeDateWithWeekday(indDate, { short: true })}`
    );
  } else if (cnDate || indDate) {
    setTradingNote(
      'ov-trading-day-note',
      `注：“今日”指 ${fmtTradeDateWithWeekday(cnDate || indDate)}，海外按各市场最新交易日`
    );
  } else {
    setTradingNote('ov-trading-day-note', '');
  }

  // 行业页：中证行业统一按最新收盘交易日标注
  setTradingNote(
    'ind-trading-day-note',
    indDate ? `注：“今日”对应最新交易日 ${fmtTradeDateWithWeekday(indDate)}` : ''
  );

  // 资金页：A 股行业板块资金流向与 A 股交易所交易日严格同步（周末/节假日指向上一交易日）
  const ffDate = cnDate || indDate;
  setTradingNote(
    'ff-trading-day-note',
    ffDate ? `注：“今日”对应最新交易日 ${fmtTradeDateWithWeekday(ffDate)}` : ''
  );
}

/* ---------- 浏览器直连官方源（与 lib/usbond.js & lib/usmacro.js 100% 同源同口径） ---------- */

const DIRECT_USBOND_PAGE_URL = 'https://data.eastmoney.com/cjsj/zmgzsyl.html';
const DIRECT_USBOND_API_URL =
  'https://datacenter-web.eastmoney.com/api/data/v1/get' +
  '?reportName=RPTA_WEB_TREASURYYIELD' +
  '&columns=SOLAR_DATE,EMM00166466,EMM00166469,EMG00001306,EMG00001310,EMG00001312' +
  '&pageNumber=1&pageSize=15&sortColumns=SOLAR_DATE&sortTypes=-1&source=WEB&client=WEB';

const DIRECT_USBOND_META = [
  { code: 'globalbd_cn10yt', group: 'bond', name: '中国10年期国债收益率', unit: '%', digits: 4, field: 'EMM00166466', url: DIRECT_USBOND_PAGE_URL },
  { code: 'globalbd_cn30yt', group: 'bond', name: '中国30年期国债收益率', unit: '%', digits: 4, field: 'EMM00166469', url: DIRECT_USBOND_PAGE_URL },
  { code: 'globalbd_us2yt', group: 'bond', name: '美债2年收益率', unit: '%', digits: 2, field: 'EMG00001306', url: DIRECT_USBOND_PAGE_URL },
  { code: 'globalbd_us10yt', group: 'bond', name: '美债10年收益率', unit: '%', digits: 2, field: 'EMG00001310', url: DIRECT_USBOND_PAGE_URL },
  { code: 'globalbd_us30yt', group: 'bond', name: '美债30年收益率', unit: '%', digits: 2, field: 'EMG00001312', url: DIRECT_USBOND_PAGE_URL },
];

const DIRECT_EM_MACRO_API_URL = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
const DIRECT_USMACRO_META = [
  { code: 'usmacro_fed_rate', group: 'usmacro', kind: 'macro', indicatorId: 'EMG00342250', name: '美联储利率', unit: '%', digits: 2, valueDivisor: 1, url: 'https://data.eastmoney.com/cjsj/foreign_0_22.html' },
  { code: 'usmacro_cpi_headline', group: 'usmacro', kind: 'macro', indicatorId: 'EMG00000733', name: '美国CPI', unit: '%', digits: 2, valueDivisor: 1, url: 'https://data.eastmoney.com/cjsj/foreign_0_12.html' },
  { code: 'usmacro_cpi', group: 'usmacro', kind: 'macro', indicatorId: 'EMG00000746', name: '美国核心CPI', unit: '%', digits: 2, valueDivisor: 1, url: 'https://data.eastmoney.com/cjsj/foreign_0_14.html' },
  { code: 'usmacro_nonfarm', group: 'usmacro', kind: 'macro', indicatorId: 'EMG00152118', name: '非农就业人数变化', unit: '万', digits: 2, valueDivisor: 10, url: 'https://data.eastmoney.com/cjsj/foreign_0_2.html' },
  { code: 'usmacro_unemployment', group: 'usmacro', kind: 'macro', indicatorId: 'EMG00001039', name: '失业率', unit: '%', digits: 2, valueDivisor: 1, url: 'https://data.eastmoney.com/cjsj/foreign_0_4.html' },
];

function toFixedSafe(v, digits) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  const rounded = Number(n.toFixed(digits));
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** 与 lib/usbond.js parseBondSeries 逐行保持完全一致 */
function parseDirectBondSeries(rows, meta) {
  const valid = (Array.isArray(rows) ? rows : []).filter(
    (r) => r && r[meta.field] != null && Number.isFinite(Number(r[meta.field]))
  );
  const latest = valid[0];
  const prev = valid[1];
  if (!latest) return { ...meta, error: 'no-data' };

  const price = toFixedSafe(latest[meta.field], meta.digits);
  const prevVal = prev ? toFixedSafe(prev[meta.field], meta.digits) : null;
  if (price == null) return { ...meta, error: 'parse-failed' };

  const change = prevVal != null ? toFixedSafe(price - prevVal, meta.digits) : null;
  const bpDigits = Math.max(0, meta.digits - 2);
  const changeBp = change != null ? toFixedSafe(change * 100, bpDigits) : null;
  const dateStr = String(latest.SOLAR_DATE || '').slice(0, 10);

  return {
    ...meta,
    price,
    prev: prevVal,
    change,
    changeBp,
    time: dateStr ? `${dateStr} 收盘` : '收盘',
  };
}

/** 简单 GET 直连官方 CORS 接口（零自定义头、零预检 OPTIONS，带时间戳穿透缓存） */
async function fetchSimpleJson(url, { timeoutMs = DIRECT_FETCH_TIMEOUT_MS, signal } = {}) {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      const abortErr = new Error('请求已取消');
      abortErr.isCanceled = true;
      throw abortErr;
    }
    signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const sep = url.includes('?') ? '&' : '?';
    const res = await fetch(`${url}${sep}_=${Date.now()}`, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    if (err && err.name === 'AbortError') {
      if (signal && signal.aborted && !timedOut) {
        const abortErr = new Error('请求已取消');
        abortErr.isCanceled = true;
        throw abortErr;
      }
      throw new Error('直连超时');
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }
}

async function fetchDirectUsBond(signal) {
  const json = await fetchSimpleJson(DIRECT_USBOND_API_URL, {
    timeoutMs: DIRECT_FETCH_TIMEOUT_MS,
    signal,
  });
  const rows = json && json.result && Array.isArray(json.result.data) ? json.result.data : [];
  if (!rows.length) throw new Error('国债数据返回为空');
  const parsed = DIRECT_USBOND_META.map((meta) => parseDirectBondSeries(rows, meta));
  if (!parsed.some((it) => it && !it.error)) throw new Error('国债数据解析失败');
  return parsed;
}

async function fetchDirectUsMacroOne(meta, signal) {
  const filter = encodeURIComponent(`(INDICATOR_ID="${meta.indicatorId}")`);
  const url =
    `${DIRECT_EM_MACRO_API_URL}?reportName=RPT_ECONOMICVALUE_USANEW&columns=ALL` +
    `&filter=${filter}&pageNumber=1&pageSize=8` +
    '&sortColumns=REPORT_DATE&sortTypes=-1&source=WEB&client=WEB';
  const json = await fetchSimpleJson(url, {
    timeoutMs: DIRECT_FETCH_TIMEOUT_MS,
    signal,
  });
  const rows = (json && json.result && json.result.data) || [];
  const row = rows.find((r) => r.VALUE != null);
  if (!row) return { ...meta, error: 'no-data' };
  const value = toFixedSafe(row.VALUE / meta.valueDivisor, meta.digits);
  const prev = toFixedSafe(row.PRE_VALUE / meta.valueDivisor, meta.digits);
  if (value == null) return { ...meta, error: 'parse-failed' };
  return {
    ...meta,
    value,
    prev,
    change: prev == null ? null : toFixedSafe(value - prev, meta.digits),
    time: row.REPORT_DATE_CH || (row.REPORT_DATE || '').slice(0, 10),
  };
}

async function fetchDirectUsMacro(signal) {
  const list = await Promise.all(
    DIRECT_USMACRO_META.map((meta) =>
      fetchDirectUsMacroOne(meta, signal).catch((err) => {
        if (err && err.isCanceled) throw err;
        return { ...meta, error: 'fetch-failed' };
      })
    )
  );
  if (!list.some((it) => it && !it.error)) throw new Error('美国宏观直连失败');
  return list;
}

function hasCompleteLocalUsMacro() {
  const list = state.data && Array.isArray(state.data.usmacro) ? state.data.usmacro : [];
  return list.length >= DIRECT_USMACRO_META.length && list.every((it) => it && !it.error);
}

/* ---------- 数据渲染与分阶段合并 ---------- */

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

function hasUsableArray(arr) {
  return Array.isArray(arr) && arr.some((it) => it && !it.error);
}

function hasUsableFundFlowObj(ff) {
  if (!ff || typeof ff !== 'object') return false;
  return ['today', '5d', '10d'].some((r) => {
    const b = ff[r];
    return b && Array.isArray(b.inflow) && Array.isArray(b.outflow) && (b.inflow.length > 0 || b.outflow.length > 0);
  });
}

function ensureStateData() {
  if (!state.data) {
    state.data = {
      schemaVersion: 1,
      generatedAt: '',
      indicesUpdatedAt: '',
      sourceStatus: {},
      indices: [],
      usbond: [],
      usmacro: [],
      pce: [],
      industries: [],
      fundflow: { today: null, '5d': null, '10d': null },
    };
  }
  if (!state.data.sourceStatus || typeof state.data.sourceStatus !== 'object') {
    state.data.sourceStatus = {};
  }
  if (!state.data.fundflow || typeof state.data.fundflow !== 'object') {
    state.data.fundflow = { today: null, '5d': null, '10d': null };
  }
  return state.data;
}

/** 将分阶段拿到的新数组安全合并进既有 industries（中证 38 行业与美股费城半导体互不覆盖） */
function mergeIndustriesParts(existingList, { cnIndustries, usIndustry }) {
  const existing = Array.isArray(existingList) ? existingList : [];
  const nextCn = hasUsableArray(cnIndustries)
    ? cnIndustries
    : existing.filter((it) => it && it.group === 'cnIndex');
  const nextUs = hasUsableArray(usIndustry)
    ? usIndustry
    : existing.filter((it) => it && it.group === 'usIndustry');
  return [...nextCn, ...nextUs];
}

function applyPayload(payload, { fromCache = false, fallbackOnly = false, persist = !fromCache && !fallbackOnly } = {}) {
  if (!payload || !Array.isArray(payload.indices)) throw new Error('数据格式不正确');
  if (!payload.indicesUpdatedAt && payload.generatedAt && hasUsableArray(payload.indices)) {
    payload.indicesUpdatedAt = payload.generatedAt;
  }
  state.data = payload;
  state.fromCache = fromCache;
  state.fallbackOnly = fallbackOnly;

  const items = collectItems(payload);

  clearSkeletons();
  renderOverview(payload);
  renderItems(items);
  renderFundFlow();
  renderTradingDayNotes();
  if (persist) {
    saveCache(payload);
  }
}

/** 首次无本地缓存时，仅用同源静态旧快照填充尚未到达的空模块，绝不覆写已实时到达的新数据 */
function applyColdFallbackMissingOnly(fbPayload, arrivedStages) {
  if (!fbPayload || !Array.isArray(fbPayload.indices)) return;
  const data = ensureStateData();

  if (!arrivedStages.has('core') && !hasUsableArray(data.indices)) {
    data.indices = fbPayload.indices;
    data.indicesUpdatedAt = fbPayload.indicesUpdatedAt || fbPayload.generatedAt || '';
    const fbUsInd = (fbPayload.industries || []).filter((it) => it && it.group === 'usIndustry');
    if (fbUsInd.length) data.industries = mergeIndustriesParts(data.industries, { usIndustry: fbUsInd });
    renderOverviewIndices(data.indices);
    upsertGroupCards(['cn', 'global', 'commodity', 'usmacro', 'usIndustry']);
  }
  if (!arrivedStages.has('bondsMacro')) {
    if (!hasUsableArray(data.usbond) && hasUsableArray(fbPayload.usbond)) {
      data.usbond = fbPayload.usbond;
      renderOverviewBonds(data.indices, data.usbond);
      upsertGroupCards(['bond']);
    }
    if (!hasUsableArray(data.usmacro) && hasUsableArray(fbPayload.usmacro)) {
      data.usmacro = fbPayload.usmacro;
      upsertGroupCards(['usmacro']);
    }
  }
  if (!arrivedStages.has('industries')) {
    const fbCn = (fbPayload.industries || []).filter((it) => it && it.group === 'cnIndex');
    if (!data.industries.some((it) => it && it.group === 'cnIndex') && hasUsableArray(fbCn)) {
      data.industries = mergeIndustriesParts(data.industries, { cnIndustries: fbCn });
      renderOverviewIndustries(data.industries);
      upsertGroupCards(['cnIndex']);
    }
    if (!hasUsableArray(data.pce) && hasUsableArray(fbPayload.pce)) {
      data.pce = fbPayload.pce;
      upsertGroupCards(['usmacro']);
    }
  }
  if (!arrivedStages.has('fundflow') && !hasUsableFundFlowObj(data.fundflow) && hasUsableFundFlowObj(fbPayload.fundflow)) {
    data.fundflow = fbPayload.fundflow;
    renderOverviewFundFlow(data.fundflow);
    renderFundFlow();
  }
  if (!data.generatedAt && fbPayload.generatedAt) {
    data.generatedAt = fbPayload.generatedAt;
  }
  state.fallbackOnly = arrivedStages.size === 0;
  renderTradingDayNotes();
}

async function fetchJsonWithTimeout(url, { timeoutMs = STAGE_TIMEOUTS_FAST[0], signal } = {}) {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      const abortErr = new Error('请求已取消');
      abortErr.isCanceled = true;
      throw abortErr;
    }
    signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const res = await fetch(url, { cache: 'no-store', signal: controller.signal });
    const cacheHeader = res.headers.get('X-EconRadar-Cache') || '';
    const refreshHeader = res.headers.get('X-EconRadar-Refresh') || '';
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const errBody = await res.json();
        if (errBody && errBody.error) detail = String(errBody.error);
      } catch (_) { /* 保留状态码提示 */ }
      throw new Error(detail);
    }
    const payload = await res.json();
    return { payload, cacheHeader, refreshHeader };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      if (signal && signal.aborted && !timedOut) {
        const abortErr = new Error('请求已取消');
        abortErr.isCanceled = true;
        throw abortErr;
      }
      throw new Error('请求超时');
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }
}

/** 分域服务端请求：小包短超时、遇单连接 TLS/丢包黑洞自动快速重连，绝不拖垮其他已独立运行的阶段 */
async function fetchScopeWithRetry(
  scope,
  {
    forceAll = false,
    extraParams = '',
    timeouts = STAGE_TIMEOUTS_FAST,
    retryDelayMs = 300,
    signal,
  } = {}
) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Error('当前网络已断开');
  }

  let lastErr = null;
  for (let attempt = 0; attempt < timeouts.length; attempt += 1) {
    const timeoutMs = timeouts[attempt];
    const url =
      `${DATA_API_URL}?scope=${encodeURIComponent(scope)}&force=${forceAll ? 'all' : '1'}` +
      `${extraParams}&_=${Date.now()}`;
    try {
      const result = await fetchJsonWithTimeout(url, { timeoutMs, signal });
      if (result.refreshHeader === 'failed' || result.cacheHeader === 'STALE') {
        throw new Error('上游数据源刷新失败');
      }
      return result;
    } catch (err) {
      if (err && err.isCanceled) throw err;
      lastErr = err;
      const msg = String((err && err.message) || '');
      const isTransportErr =
        msg === '请求超时' || /failed to fetch|load failed|network|reset|timeout/i.test(msg);
      // 服务端明确返回 5xx 时最多重试 1 次；纯网络/建连超时按完整 timeouts 队列快速切换重连
      const maxAttempt = isTransportErr ? timeouts.length - 1 : Math.min(1, timeouts.length - 1);
      const canRetry =
        attempt < maxAttempt &&
        (!signal || !signal.aborted) &&
        !document.hidden &&
        (typeof navigator === 'undefined' || navigator.onLine !== false);
      if (!canRetry) break;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
  throw lastErr || new Error('数据刷新失败');
}

/** 阶段 1：中美国债 + 美国宏观（优先浏览器直连东财数据中心官方 API，异常时自动回退服务端兜底） */
async function runStageBondsMacro({ manual = false, forceAll = false, signal } = {}) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Error('当前网络已断开');
  }

  const needMacro =
    forceAll ||
    manual ||
    !hasCompleteLocalUsMacro() ||
    Date.now() - state.directMacroOkAt >= DIRECT_MACRO_FRESH_MS;

  let bonds = null;
  let macro = null;
  let directFailed = false;

  try {
    const tasks = [
      fetchDirectUsBond(signal).catch((err) => {
        if (err && err.isCanceled) throw err;
        return null;
      }),
      needMacro
        ? fetchDirectUsMacro(signal).catch((err) => {
            if (err && err.isCanceled) throw err;
            return null;
          })
        : Promise.resolve(state.data && state.data.usmacro ? state.data.usmacro : null),
    ];
    const [bRes, mRes] = await Promise.all(tasks);
    if (hasUsableArray(bRes)) bonds = bRes;
    else directFailed = true;
    if (hasUsableArray(mRes)) {
      macro = mRes;
      if (needMacro && mRes.length >= DIRECT_USMACRO_META.length && mRes.every((it) => it && !it.error)) {
        state.directMacroOkAt = Date.now();
      }
    } else if (needMacro) {
      directFailed = true;
    }
  } catch (err) {
    if (err && err.isCanceled) throw err;
    directFailed = true;
  }

  // 若直连任一项失败，静默走服务端兜底补齐，保证双保险
  if (directFailed) {
    try {
      const { payload } = await fetchScopeWithRetry('bonds_macro', {
        forceAll,
        timeouts: STAGE_TIMEOUTS_FAST,
        retryDelayMs: 300,
        signal,
      });
      if (!bonds && hasUsableArray(payload.usbond)) bonds = payload.usbond;
      if (!macro && hasUsableArray(payload.usmacro)) macro = payload.usmacro;
    } catch (err) {
      if (err && err.isCanceled) throw err;
      if (!bonds && !macro) throw err;
    }
  }

  if (!bonds && !macro) throw new Error('债券与宏观获取失败');

  const nowIso = new Date().toISOString();
  const data = ensureStateData();
  if (bonds) {
    data.usbond = bonds;
    data.sourceStatus.usbond = { ok: true, direct: !directFailed };
  }
  if (macro) {
    data.usmacro = macro;
    data.sourceStatus.usmacro = { ok: true, direct: !directFailed };
  }
  data.generatedAt = nowIso;
  state.fromCache = false;
  state.fallbackOnly = false;

  renderOverviewBonds(data.indices, data.usbond);
  upsertGroupCards(['bond', 'usmacro']);

  return { ok: Boolean(bonds), partial: !bonds || (needMacro && !macro), generatedAt: nowIso };
}

/** 阶段 2：核心实时行情（15 核心指数/外汇/大宗 + 费城半导体），约 4KB */
async function runStageCore({ forceAll = false, signal } = {}) {
  const { payload } = await fetchScopeWithRetry('core', {
    forceAll,
    timeouts: STAGE_TIMEOUTS_FAST,
    retryDelayMs: 300,
    signal,
  });

  if (!payload || !hasUsableArray(payload.indices)) {
    throw new Error('核心指数数据无效');
  }
  if (payload.sourceStatus && payload.sourceStatus.indices && payload.sourceStatus.indices.ok === false) {
    throw new Error(payload.sourceStatus.indices.error || '核心指数行情刷新失败');
  }

  const tsIso = payload.generatedAt || new Date().toISOString();
  const data = ensureStateData();
  data.indices = payload.indices;
  data.indicesUpdatedAt = tsIso;
  data.generatedAt = tsIso;
  if (Array.isArray(payload.usIndustry) && hasUsableArray(payload.usIndustry)) {
    data.industries = mergeIndustriesParts(data.industries, { usIndustry: payload.usIndustry });
  }
  data.sourceStatus.indices = (payload.sourceStatus && payload.sourceStatus.indices) || { ok: true };
  state.fromCache = false;
  state.fallbackOnly = false;

  renderOverviewIndices(data.indices);
  upsertGroupCards(['cn', 'global', 'commodity', 'usmacro', 'usIndustry']);
  renderTradingDayNotes();

  return { ok: true, partial: false, generatedAt: tsIso };
}

/** 阶段 3：行业板块资金流向（today / 5d / 10d），约 4.2KB */
async function runStageFundFlow({ forceAll = false, signal } = {}) {
  const { payload } = await fetchScopeWithRetry('fundflow', {
    forceAll,
    timeouts: STAGE_TIMEOUTS_FAST,
    retryDelayMs: 350,
    signal,
  });

  if (!payload || !hasUsableFundFlowObj(payload.fundflow)) {
    throw new Error('资金流向数据无效');
  }

  const tsIso = payload.generatedAt || new Date().toISOString();
  const data = ensureStateData();
  const nextFf = { ...(data.fundflow || {}) };
  for (const r of ['today', '5d', '10d']) {
    const bucket = payload.fundflow[r];
    if (bucket && Array.isArray(bucket.inflow) && Array.isArray(bucket.outflow) && (bucket.inflow.length > 0 || bucket.outflow.length > 0)) {
      nextFf[r] = bucket;
    }
  }
  data.fundflow = nextFf;
  if (payload.sourceStatus && payload.sourceStatus.fundflow) {
    data.sourceStatus.fundflow = payload.sourceStatus.fundflow;
  }
  if (!data.generatedAt || tsIso > data.generatedAt) data.generatedAt = tsIso;
  state.fromCache = false;
  state.fallbackOnly = false;

  renderOverviewFundFlow(data.fundflow);
  renderFundFlow();

  const ffStatus = (payload.sourceStatus && payload.sourceStatus.fundflow) || {};
  const anySubFailed = ['today', '5d', '10d'].some((r) => ffStatus[r] && ffStatus[r].ok === false);
  return { ok: true, partial: anySubFailed, generatedAt: tsIso };
}

/** 阶段 4：中证 38 行业（支持交易日比对免重传 26KB）+ 美国 PCE */
async function runStageIndustries({ forceAll = false, signal } = {}) {
  const localCnDate = !forceAll ? getCompleteLocalCnTradeDate(state.data) : '';
  const useLight = Boolean(localCnDate);

  let result = await fetchScopeWithRetry('industries', {
    forceAll,
    extraParams: useLight ? `&indDate=${encodeURIComponent(localCnDate)}` : '',
    timeouts: useLight ? STAGE_TIMEOUTS_FAST : STAGE_TIMEOUTS_IND_FULL,
    retryDelayMs: 350,
    signal,
  });
  let payload = result.payload;

  // 防御校验：若服务端判定无变化但本地意外丢失完整 38 项，立即补拉一次全量确保绝不缺失
  if (payload && payload.cnUnchanged && !getCompleteLocalCnTradeDate(state.data)) {
    result = await fetchScopeWithRetry('industries', {
      forceAll,
      timeouts: STAGE_TIMEOUTS_IND_FULL,
      retryDelayMs: 350,
      signal,
    });
    payload = result.payload;
  }

  if (!payload) throw new Error('行业指数响应无效');

  const tsIso = payload.generatedAt || new Date().toISOString();
  const data = ensureStateData();
  const indStatus = (payload.sourceStatus && payload.sourceStatus.industries) || { ok: true };
  const pceStatus = (payload.sourceStatus && payload.sourceStatus.pce) || { ok: true };

  let updatedInd = false;
  if (!payload.cnUnchanged && hasUsableArray(payload.cnIndustries)) {
    data.industries = mergeIndustriesParts(data.industries, { cnIndustries: payload.cnIndustries });
    updatedInd = true;
  }
  let updatedPce = false;
  if (hasUsableArray(payload.pce)) {
    data.pce = payload.pce;
    updatedPce = true;
  }

  data.sourceStatus.industries = indStatus;
  data.sourceStatus.pce = pceStatus;
  if (!data.generatedAt || tsIso > data.generatedAt) data.generatedAt = tsIso;
  state.fromCache = false;
  state.fallbackOnly = false;

  if (updatedInd) {
    renderOverviewIndustries(data.industries);
    upsertGroupCards(['cnIndex']);
    renderTradingDayNotes();
  }
  if (updatedPce) {
    upsertGroupCards(['usmacro']);
  }

  if (indStatus.ok === false) {
    throw new Error(indStatus.error || '中证行业刷新失败');
  }
  return { ok: true, partial: pceStatus.ok === false, generatedAt: tsIso };
}

function stopStayTimer() {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
}

function stopBackgroundTimers() {
  stopStayTimer();
  if (initialSyncTimer) {
    clearTimeout(initialSyncTimer);
    initialSyncTimer = null;
  }
  if (syncPullTimer) {
    clearInterval(syncPullTimer);
    syncPullTimer = null;
  }
}

/** 仅当页面保持前台可见持续停留满 10 分钟后，才触发下一次刷新；切后台或关闭立即停表 */
function scheduleStayRefresh(delayMs = STAY_REFRESH_MS) {
  stopStayTimer();
  if (document.hidden) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    if (!document.hidden) loadData({ reason: 'stay10m' });
  }, Math.max(1000, delayMs));
}

function startSyncPull() {
  if (syncPullTimer || document.hidden) return;
  syncPullTimer = setInterval(() => {
    if (!document.hidden) pullOrders();
  }, SYNC_PULL_MS);
}

/** 错峰同步跨设备排序：避免页面刚打开时与行情数据争抢同一条 TLS 连接 */
function scheduleDeferredOrderSync(delayMs = 2500) {
  if (initialSyncTimer) clearTimeout(initialSyncTimer);
  if (document.hidden) return;
  initialSyncTimer = setTimeout(() => {
    initialSyncTimer = null;
    if (!document.hidden) pullOrders();
  }, delayMs);
}

const ALL_STAGES = ['bondsMacro', 'core', 'fundflow', 'industries'];

async function loadData({ reason = 'open', manual = false, forceAll = false, onlyStages = null } = {}) {
  if (reason === 'stay10m' && document.hidden) return;
  // 停留 10 分钟触发定时刷新时若用户正在拖拽卡片，顺延 15 秒避免打断手势
  if (reason === 'stay10m' && isDragging) {
    scheduleStayRefresh(15 * 1000);
    return;
  }

  if (state.loading) {
    // 移动端切后台可能冻结进行中的网络请求；切回前台若发现旧请求已挂起过久，主动中止并重启新刷新
    const inflightAge = Date.now() - activeFetchStartedAt;
    if (reason === 'resume' && inflightAge >= STALE_INFLIGHT_MS) {
      if (activeFetchController) activeFetchController.abort();
    } else {
      return;
    }
  }

  const targetStages =
    Array.isArray(onlyStages) && onlyStages.length
      ? onlyStages.filter((k) => ALL_STAGES.includes(k))
      : [...ALL_STAGES];
  if (!targetStages.length) return;

  const seq = ++activeRequestSeq;
  const controller = new AbortController();
  activeFetchController = controller;
  activeFetchStartedAt = Date.now();

  stopStayTimer();
  state.loading = true;
  state.retrying = false;
  state.lastError = '';
  state.stagesDone = 0;
  state.stagesTotal = targetStages.length;
  renderStatus();

  const arrivedStages = new Set();
  const stageErrors = new Map();
  const partialStages = new Set();
  let latestSuccessIso = '';
  let coldFallbackTimer = null;
  let coldFallbackDone = false;

  // 首次无本地缓存时，若 2.5 秒后核心与行业仍未回来，先用同源静态旧快照填补白屏（绝不覆盖已到达的实时阶段）
  if (!state.data && targetStages.length === ALL_STAGES.length) {
    coldFallbackTimer = setTimeout(async () => {
      coldFallbackTimer = null;
      if (seq !== activeRequestSeq || controller.signal.aborted) return;
      if (arrivedStages.has('core') && arrivedStages.has('industries')) return;
      try {
        const fb = await fetchJsonWithTimeout(`data/latest.json?_=${Date.now()}`, {
          timeoutMs: FALLBACK_FETCH_TIMEOUT_MS,
          signal: controller.signal,
        });
        if (seq !== activeRequestSeq || controller.signal.aborted) return;
        coldFallbackDone = true;
        applyColdFallbackMissingOnly(fb.payload, arrivedStages);
      } catch (_) { /* 静态兜底失败不影响正在进行的实时阶段 */ }
    }, COLD_FALLBACK_DELAY_MS);
  }

  const runners = {
    bondsMacro: () => runStageBondsMacro({ manual, forceAll, signal: controller.signal }),
    core: () => runStageCore({ forceAll, signal: controller.signal }),
    fundflow: () => runStageFundFlow({ forceAll, signal: controller.signal }),
    industries: () => runStageIndustries({ forceAll, signal: controller.signal }),
  };

  let stayDelay = STAY_REFRESH_MS;
  try {
    await Promise.all(
      targetStages.map(async (stageKey) => {
        try {
          const res = await runners[stageKey]();
          if (seq !== activeRequestSeq) return;
          arrivedStages.add(stageKey);
          if (res && res.partial) partialStages.add(stageKey);
          if (res && res.generatedAt && (!latestSuccessIso || res.generatedAt > latestSuccessIso)) {
            latestSuccessIso = res.generatedAt;
          }
          // 任一实时阶段到位即立刻持久化最新合并快照，避免用户秒关丢失已刷出的新数据
          if (state.data && !state.fallbackOnly) saveCache(state.data);
        } catch (err) {
          if (seq !== activeRequestSeq || (err && err.isCanceled)) return;
          stageErrors.set(stageKey, String((err && err.message) || err || '网络异常'));
        } finally {
          if (seq === activeRequestSeq) {
            state.stagesDone += 1;
            renderStatus();
          }
        }
      })
    );

    if (seq !== activeRequestSeq || controller.signal.aborted) return;
    if (coldFallbackTimer) {
      clearTimeout(coldFallbackTimer);
      coldFallbackTimer = null;
    }

    if (reason === 'stay10m' && isDragging) {
      stayDelay = 15 * 1000;
    }

    // 计算合并后的未更新阶段集合（局部重试时保留之前尚未修复的其他失败阶段）
    const prevUnresolved =
      onlyStages && Array.isArray(state.failedStages)
        ? state.failedStages.filter((k) => !targetStages.includes(k))
        : [];
    const currentFailed = [...stageErrors.keys()];
    const allFailed = [...new Set([...prevUnresolved, ...currentFailed])];
    const allPartial = [...new Set([...allFailed, ...partialStages])];

    if (arrivedStages.size === 0) {
      // 本轮所有目标阶段均失败
      state.failedStages = allFailed.length ? allFailed : targetStages;
      state.statusKind = 'error';
      const firstErr = [...stageErrors.values()][0] || '网络异常';
      state.lastError = firstErr;

      if (state.data) {
        const oldStamp = getDisplayTimestampIso() ? fmtDisplayTime(getDisplayTimestampIso()) : '';
        showToast(
          oldStamp
            ? `刷新失败（${firstErr}），当前仍展示 ${oldStamp} 数据，点击可重试`
            : `刷新失败（${firstErr}），请点击刷新重试`
        );
      } else if (!coldFallbackDone) {
        try {
          const fb = await fetchJsonWithTimeout(`data/latest.json?_=${Date.now()}`, {
            timeoutMs: FALLBACK_FETCH_TIMEOUT_MS,
            signal: controller.signal,
          });
          if (seq !== activeRequestSeq) return;
          applyPayload(fb.payload, { fromCache: false, fallbackOnly: true, persist: false });
          showToast(
            `实时刷新失败（${firstErr}），暂展示 ${fmtDisplayTime(fb.payload.generatedAt)} 静态旧快照，请点击重试`
          );
        } catch (_) {
          if (seq !== activeRequestSeq) return;
          clearSkeletons();
          showToast(`刷新失败（${firstErr}），请检查网络后点击刷新重试`);
        }
      }
      return;
    }

    // 至少有阶段实时成功：清理残留骨架屏并持久化合并数据
    clearSkeletons();
    if (state.data) saveCache(state.data);

    if (allPartial.length > 0) {
      state.failedStages = allPartial;
      state.statusKind = 'partial';
      const failNames = allPartial.map((k) => (STAGE_LABELS[k] ? STAGE_LABELS[k].full : k));
      state.lastError = `${failNames.join('、')}未更新，已沿用上次数据`;
      if (!allFailed.includes('core')) state.lastRefreshOkAt = Date.now();
      if (manual) {
        const stampSec = latestSuccessIso ? fmtBeijingClockSec(latestSuccessIso) : '';
        showToast(
          stampSec
            ? `已更新至 ${stampSec}（${failNames.join('、')}未更新，点击状态栏可单独重试）`
            : `${failNames.join('、')}未更新，点击状态栏可单独重试`
        );
      }
    } else {
      state.failedStages = [];
      state.statusKind = 'live';
      state.lastError = '';
      state.lastRefreshOkAt = Date.now();
      if (manual) {
        const stampSec = latestSuccessIso ? fmtBeijingClockSec(latestSuccessIso) : fmtBeijingClockSec(new Date().toISOString());
        showToast(`已刷新最新数据 · ${stampSec}`);
      }
    }
  } finally {
    if (coldFallbackTimer) clearTimeout(coldFallbackTimer);
    if (seq === activeRequestSeq) {
      state.loading = false;
      state.retrying = false;
      if (activeFetchController === controller) activeFetchController = null;
      renderStatus();
      scheduleStayRefresh(stayDelay);
      // 首轮行情刷完后再同步跨设备排序，零连接争抢
      if (reason === 'open' || reason === 'resume') {
        scheduleDeferredOrderSync(300);
      }
    }
  }
}

let swRegistration = null;
let swReloading = false;
let lastVersionCheckAt = 0;

/** 检测远端 version.json：一旦发现新发版，清空缓存并在原网址直接重载最新前端代码 */
async function checkAppVersionUpdate({ force = false } = {}) {
  if (swReloading || (typeof navigator !== 'undefined' && navigator.onLine === false)) return;
  const now = Date.now();
  if (!force && now - lastVersionCheckAt < VERSION_CHECK_GAP_MS) return;
  lastVersionCheckAt = now;

  if (swRegistration) swRegistration.update().catch(() => {});

  try {
    const res = await fetch(`version.json?_=${now}`, { cache: 'no-store' });
    if (!res.ok) return;
    const info = await res.json();
    const remoteVer = info && typeof info.v === 'string' ? info.v.trim() : '';
    if (!remoteVer || remoteVer === APP_VERSION) return;

    // 防循环保护：同一目标版本单次会话只自动重载一次
    try {
      if (sessionStorage.getItem(VERSION_RELOAD_KEY) === remoteVer) return;
      sessionStorage.setItem(VERSION_RELOAD_KEY, remoteVer);
      sessionStorage.setItem(RELOAD_PAGE_KEY, currentPage);
    } catch (_) { /* 隐私模式禁用 sessionStorage 时继续重载 */ }

    swReloading = true;
    if ('caches' in window) {
      await caches
        .keys()
        .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
        .catch(() => {});
    }
    location.reload();
  } catch (_) { /* 离线或临时抖动时忽略，下次切回再检 */ }
}

function handleBecameVisible() {
  if (document.hidden) {
    stopBackgroundTimers();
    return;
  }
  checkAppVersionUpdate({ force: true });
  startSyncPull();

  if (state.loading) {
    if (Date.now() - activeFetchStartedAt >= STALE_INFLIGHT_MS) {
      loadData({ reason: 'resume' });
    }
    return;
  }

  // 每次重新切回前台均立即刷新最新数据（5 秒内刚完成且状态全绿时才免重复，防手滑秒切抖动）
  const needImmediate =
    !state.data ||
    state.fromCache ||
    state.fallbackOnly ||
    state.statusKind !== 'live' ||
    Date.now() - state.lastRefreshOkAt >= RESUME_MIN_GAP_MS;

  if (needImmediate) {
    loadData({ reason: 'resume' });
  } else {
    scheduleDeferredOrderSync(600);
    const elapsed = Date.now() - state.lastRefreshOkAt;
    scheduleStayRefresh(Math.max(1000, STAY_REFRESH_MS - elapsed));
  }
}

/* ---------- 启动 ---------- */

applyMarketGroupOrder();
applyIndustryGroupOrder();

showSkeletons();

const cached = loadCache();
if (cached) {
  applyPayload(cached, { fromCache: true, fallbackOnly: false, persist: false });
  state.statusKind = 'cache';
}

if (!document.hidden) {
  checkAppVersionUpdate({ force: true });
  loadData({ reason: 'open' });
  startSyncPull();
} else {
  renderStatus();
}

refreshBtn.addEventListener('click', () => {
  checkAppVersionUpdate({ force: true });
  loadData({ reason: 'manual', manual: true });
});

function triggerStatusRetry() {
  if (state.loading) return;
  if (state.statusKind === 'partial' && state.failedStages && state.failedStages.length > 0) {
    loadData({ reason: 'manual', manual: true, onlyStages: [...state.failedStages] });
  } else if (state.statusKind === 'error' || state.statusKind === 'partial') {
    loadData({ reason: 'manual', manual: true });
  }
}

// 刷新失败或部分未更新时，点击状态栏胶囊可精准重试未更新模块（手机端触控更顺手）
dataStatusEl.addEventListener('click', triggerStatusRetry);
dataStatusEl.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  if (state.loading) return;
  if (state.statusKind === 'error' || state.statusKind === 'partial') {
    e.preventDefault();
    triggerStatusRetry();
  }
});

// 打开/切回页面立即实时刷新；持续停留满 10 分钟后每 10 分钟刷新；切后台、锁屏或关闭页面立即停表零请求
document.addEventListener('visibilitychange', handleBecameVisible);
window.addEventListener('pagehide', stopBackgroundTimers);
window.addEventListener('pageshow', (e) => {
  if (e.persisted) handleBecameVisible();
});
window.addEventListener('online', () => {
  if (!document.hidden && !state.loading && state.statusKind !== 'live') {
    loadData({ reason: 'online' });
  }
});

for (const grid of Object.values(grids)) setupGridDnd(grid);
for (const grid of Object.values(pinnedGrids)) setupPinnedDnd(grid);
applyMarketView();
applyIndustryView();

// 概览页「行业表现」三档周期切换（今日 / 1周 / 1月）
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

// 概览页「资金流向」三档周期切换（今日 / 5日 / 10日）
const ovFfRangeEl = document.getElementById('ov-ff-range');
if (ovFfRangeEl) {
  ovFfRangeEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-ff-range]');
    if (!btn) return;
    ovFfRange = btn.dataset.ffRange;
    ovFfRangeEl.querySelectorAll('.ov-seg-btn').forEach((b) =>
      b.classList.toggle('active', b === btn)
    );
    if (state.data) renderOverviewFundFlow(state.data.fundflow);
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

let marketGroupDragEndedAt = 0;
let marketGroupDragStarted = false;

function setupMarketGroupDnd() {
  const ctrl = document.getElementById(MARKET_GROUP_ORDER_ID);
  if (!window.Sortable || !ctrl) return;
  window.Sortable.create(ctrl, {
    animation: 180,
    draggable: '.market-group-pill:not([data-mgroup="all"])',
    delay: 240,
    delayOnTouchOnly: true,
    touchStartThreshold: 5,
    forceFallback: true,
    fallbackTolerance: 4,
    fallbackOnBody: true,
    ghostClass: 'sortable-ghost',
    chosenClass: 'sortable-chosen',
    dragClass: 'sortable-drag',
    onMove: (evt) => !evt.related || evt.related.dataset.mgroup !== 'all',
    onStart: () => {
      isDragging = true;
      marketGroupDragStarted = true;
      closeContextMenu();
    },
    onEnd: () => {
      isDragging = false;
      if (marketGroupDragStarted) {
        marketGroupDragEndedAt = Date.now();
        marketGroupDragStarted = false;
      }
      saveMarketGroupOrder();
      refitAllTitles();
      refitAllPills();
    },
  });
}

setupMarketGroupDnd();

const marketGroupCtrl = document.getElementById(MARKET_GROUP_ORDER_ID);
if (marketGroupCtrl) {
  marketGroupCtrl.addEventListener('click', (e) => {
    if (Date.now() - marketGroupDragEndedAt < 180) return;
    const btn = e.target.closest('[data-mgroup]');
    if (!btn) return;
    setMarketGroup(btn.dataset.mgroup);
  });
}

let groupDragEndedAt = 0;

function setupIndustryGroupDnd() {
  const ctrl = document.getElementById(IND_GROUP_ORDER_ID);
  if (!window.Sortable || !ctrl) return;
  window.Sortable.create(ctrl, {
    animation: 160,
    draggable: '.ind-group-pill:not([data-sgroup="all"])',
    delay: 260,
    delayOnTouchOnly: true,
    touchStartThreshold: 4,
    forceFallback: true,
    fallbackTolerance: 4,
    fallbackOnBody: true,
    ghostClass: 'sortable-ghost',
    chosenClass: 'sortable-chosen',
    dragClass: 'sortable-drag',
    onMove: (evt) => !evt.related || evt.related.dataset.sgroup !== 'all',
    onStart: () => {
      isDragging = true;
      closeContextMenu();
    },
    onEnd: () => {
      isDragging = false;
      groupDragEndedAt = Date.now();
      saveIndustryGroupOrder();
    },
  });
}

setupIndustryGroupDnd();

const indGroupCtrl = document.getElementById(IND_GROUP_ORDER_ID);
if (indGroupCtrl) {
  indGroupCtrl.addEventListener('click', (e) => {
    if (Date.now() - groupDragEndedAt < 180) return;
    const btn = e.target.closest('[data-sgroup]');
    if (!btn) return;
    indGroup = btn.dataset.sgroup;
    indGroupCtrl.querySelectorAll('.ind-group-pill').forEach((b) =>
      b.classList.toggle('active', b === btn)
    );
    applyIndustryView();
    refitAllTitles();
    refitAllPills();
  });
}

// 注册 Service Worker：updateViaCache:'none' 绕过 600s HTTP 缓存；新版接管时自动重载生效
if ('serviceWorker' in navigator) {
  const hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || swReloading) return;
    swReloading = true;
    location.reload();
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('sw.js', { updateViaCache: 'none' })
      .then((reg) => {
        swRegistration = reg;
        reg.update().catch(() => {});
      })
      .catch(() => {});
  });
}
