'use strict';

/**
 * EconRadar 按需实时数据 API（Cloudflare Pages Functions + KV）
 *
 * 规则：
 *   - 无人打开页面时零定时任务、零上游抓取；
 *   - GET /api/data?force=1  ：打开页面 / 切回前台 / 停留满 10 分钟 / 点击刷新时直刷全部实时行情
 *                              （3 秒极短防双击冷却；低频月度宏观与历史日 K 锚点在 60 分钟内复用，
 *                              同时周/月涨跌幅仍按最新实时价动态重算）；
 *   - GET /api/data?force=all：强制重拉包括低频宏观与历史日 K 在内的全量源；
 *   - GET /api/data          ：兼容不带 force 的旧调用（10 分钟内返回缓存，满 10 分钟现场抓取）。
 *
 * 复用仓库根 lib/ 数据源，与 Electron 桌面版、scripts/collect.js 保持唯一数据源与相同结构契约。
 */

import indicesMod from '../../../lib/indices.js';
import indexPerfMod from '../../../lib/indexperf.js';
import usbondMod from '../../../lib/usbond.js';
import usmacroMod from '../../../lib/usmacro.js';
import uspceMod from '../../../lib/uspce.js';
import industriesMod from '../../../lib/industries.js';
import fundflowMod from '../../../lib/fundflow.js';

const { fetchSinaBatch, INDEX_META } = indicesMod;
const { fetchIndexBars, computePerfMap, attachIndexPerf, PERF_TARGETS } = indexPerfMod;
const { fetchUsBond } = usbondMod;
const { fetchUsMacro, MACRO_META } = usmacroMod;
const { fetchUsPce, PCE_META } = uspceMod;
const {
  fetchCnIndustries,
  getCompleteCnTradeDate,
  INDUSTRY_META,
  CN_INDEX_META,
  US_INDUSTRY_META,
} = industriesMod;
const { fetchFundFlow } = fundflowMod;

const VALID_INDUSTRY_CODES = new Set(INDUSTRY_META.map((m) => m.code));
const VALID_CN_CODES = new Set(CN_INDEX_META.map((m) => m.code));
const US_IND_CODES = new Set(US_INDUSTRY_META.map((m) => m.code));
const CORE_SINA_META = [...INDEX_META, ...US_INDUSTRY_META];
const PERF_CODES = PERF_TARGETS.map((t) => t.code);
const FF_RANGES = ['today', '5d', '10d'];

const SNAPSHOT_KEY = 'snapshot:latest:v1';
const INDEX_BARS_KEY = 'indexbars:latest:v1';
const MOD_KEYS = {
  core: 'mod:core:v1',
  fundflow: 'mod:fundflow:v1',
  industries: 'mod:industries:v1',
  pce: 'mod:pce:v1',
  usbond: 'mod:usbond:v1',
  usmacro: 'mod:usmacro:v1',
};
const TTL_MS = 10 * 60 * 1000;
const FORCE_COOLDOWN_MS = 3 * 1000;
const LOW_FREQ_TTL_MS = 60 * 60 * 1000;
const INDEX_BARS_TTL_MS = 60 * 60 * 1000;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Expose-Headers': 'X-EconRadar-Cache, X-EconRadar-Age, X-EconRadar-Refresh, X-EconRadar-Scope',
  'Cache-Control': 'no-store',
};

/** 同实例纯数据内存缓存：吸收 KV 最终一致性窗口（严禁缓存跨请求 Promise，防 Cloudflare 请求隔离 502） */
let memSnapshot = null;
let memIndexBars = null;
const memModules = {
  core: null,
  fundflow: null,
  industries: null,
  pce: null,
  usbond: null,
  usmacro: null,
};

function beijingStamp(ms) {
  const d = new Date(ms + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ` +
    `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`
  );
}

function beijingDateOf(ms) {
  return beijingStamp(ms).slice(0, 10);
}

/** 一组数据里至少有一条有效项才算抓取成功 */
function hasUsableData(value) {
  if (Array.isArray(value)) return value.some((item) => item && !item.error);
  return !!(
    value &&
    Array.isArray(value.inflow) &&
    Array.isArray(value.outflow) &&
    (value.inflow.length > 0 || value.outflow.length > 0)
  );
}

/** 校验低频数组是否完整有效（无单项报错），避免把残缺数据长期缓存 */
function isCompleteArray(list, expectedCount) {
  return (
    Array.isArray(list) &&
    list.length >= expectedCount &&
    list.every((item) => item && !item.error)
  );
}

/** 数组源合并单条兜底：新结果中个别项失败时，从上次快照补回同 code 有效项，避免某张卡片闪现「暂无数据」 */
function mergeArrayFallback(freshList, prevList) {
  if (!Array.isArray(freshList) || !Array.isArray(prevList) || !prevList.length) return freshList;
  const prevMap = new Map(prevList.filter((it) => it && it.code && !it.error).map((it) => [it.code, it]));
  return freshList.map((item) => (item && item.error && prevMap.has(item.code) ? prevMap.get(item.code) : item));
}

/** 给任意异步任务加硬超时上限，防止单个上游挂死拖垮整页实时刷新 */
function runWithDeadline(fn, deadlineMs, label) {
  let timer;
  return Promise.race([
    Promise.resolve().then(fn),
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${label} 超时（>${(deadlineMs / 1000).toFixed(1)}s）`)),
        deadlineMs
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * 单源抓取（带硬总预算）：
 * 首次快速失败时在预算允许范围内短暂重试一次；若已耗尽预算则立即回退旧值，绝不把整页拖至超时。
 */
async function collectSource(name, fetchFn, prevValue, { totalBudgetMs = 8500, firstAttemptMs = 5500 } = {}) {
  const startedAt = Date.now();
  let lastError = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const elapsed = Date.now() - startedAt;
    const remaining = totalBudgetMs - elapsed;
    if (remaining < 1800) break;

    const attemptBudget = attempt === 0 ? Math.min(firstAttemptMs, remaining) : remaining;
    try {
      const data = await runWithDeadline(fetchFn, attemptBudget, name);
      if (hasUsableData(data)) {
        const merged = Array.isArray(data) ? mergeArrayFallback(data, prevValue) : data;
        return { value: merged, status: { ok: true, ms: Date.now() - startedAt } };
      }
      throw new Error('empty result');
    } catch (err) {
      lastError = err;
      const leftAfter = totalBudgetMs - (Date.now() - startedAt);
      if (attempt === 0 && leftAfter >= 2200) {
        await new Promise((resolve) => setTimeout(resolve, 300));
      } else {
        break;
      }
    }
  }

  const message = String((lastError && lastError.message) || lastError);
  if (hasUsableData(prevValue)) {
    return {
      value: prevValue,
      status: { ok: false, stale: true, ms: Date.now() - startedAt, error: message },
    };
  }
  return {
    value: Array.isArray(prevValue) ? prevValue : null,
    status: { ok: false, stale: false, ms: Date.now() - startedAt, error: message },
  };
}

function parseSnapshot(raw) {
  if (!raw) return null;
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.schemaVersion === 1 &&
      typeof parsed.generatedAt === 'string'
    ) {
      return parsed;
    }
  } catch (_) { /* 忽略损坏缓存 */ }
  return null;
}

function parseIndexBarsCache(raw) {
  if (!raw) return null;
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.fetchedAt === 'number' &&
      typeof parsed.beijingDate === 'string' &&
      parsed.bars &&
      typeof parsed.bars === 'object'
    ) {
      return parsed;
    }
  } catch (_) { /* 忽略损坏缓存 */ }
  return null;
}

function isIndexBarsFresh(entry, nowMs) {
  if (!entry) return false;
  if (entry.beijingDate !== beijingDateOf(nowMs)) return false;
  const age = nowMs - entry.fetchedAt;
  if (!Number.isFinite(age) || age < 0 || age >= INDEX_BARS_TTL_MS) return false;
  return PERF_CODES.every((code) => Array.isArray(entry.bars[code]) && entry.bars[code].length >= 2);
}

function pickNewer(a, b) {
  if (!a) return b;
  if (!b) return a;
  const ta = Date.parse(a.generatedAt) || 0;
  const tb = Date.parse(b.generatedAt) || 0;
  return tb > ta ? b : a;
}

async function readCachedSnapshot(env) {
  let kvSnapshot = null;
  if (env && env.ORDER_KV) {
    try {
      kvSnapshot = parseSnapshot(await env.ORDER_KV.get(SNAPSHOT_KEY));
    } catch (_) { /* KV 读取偶发异常时回退内存或重抓 */ }
  }
  const latest = pickNewer(memSnapshot, kvSnapshot);
  if (latest) memSnapshot = latest;
  return latest;
}

async function readCachedIndexBars(env, nowMs) {
  if (isIndexBarsFresh(memIndexBars, nowMs)) return memIndexBars;
  let kvEntry = null;
  if (env && env.ORDER_KV) {
    try {
      kvEntry = parseIndexBarsCache(await env.ORDER_KV.get(INDEX_BARS_KEY));
    } catch (_) { /* 忽略 KV 异常 */ }
  }
  const best =
    kvEntry && (!memIndexBars || kvEntry.fetchedAt > memIndexBars.fetchedAt)
      ? kvEntry
      : memIndexBars;
  if (best) memIndexBars = best;
  return isIndexBarsFresh(best, nowMs) ? best : null;
}

function persistKv(env, waitUntil, key, value) {
  if (!env || !env.ORDER_KV) return Promise.resolve();
  const task = env.ORDER_KV.put(key, JSON.stringify(value)).catch(() => {
    /* KV 写入失败不阻断本次响应 */
  });
  if (typeof waitUntil === 'function') {
    waitUntil(task);
    return Promise.resolve();
  }
  return task;
}

function parseModuleEntry(raw) {
  if (!raw) return null;
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (parsed && typeof parsed === 'object' && typeof parsed.updatedAt === 'number') {
      return parsed;
    }
  } catch (_) { /* 忽略损坏缓存 */ }
  return null;
}

async function readModuleCache(env, name) {
  const key = MOD_KEYS[name];
  if (!key) return null;
  let kvEntry = null;
  if (env && env.ORDER_KV) {
    try {
      kvEntry = parseModuleEntry(await env.ORDER_KV.get(key));
    } catch (_) { /* KV 偶发异常时回退内存 */ }
  }
  const mem = memModules[name];
  const best = kvEntry && (!mem || kvEntry.updatedAt > mem.updatedAt) ? kvEntry : mem;
  if (best) memModules[name] = best;
  return best || null;
}

function writeModuleCache(env, waitUntil, name, entry) {
  const key = MOD_KEYS[name];
  if (!key) return Promise.resolve();
  memModules[name] = entry;
  return persistKv(env, waitUntil, key, entry);
}

/** 一次新浪请求同时拉取 15 只核心指数与费城半导体，拆分并各自兜底 */
async function collectCoreSina(prevIndices, prevUsIndustry, { totalBudgetMs = 8500, firstAttemptMs = 5000 } = {}) {
  const startedAt = Date.now();
  let lastError = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const elapsed = Date.now() - startedAt;
    const remaining = totalBudgetMs - elapsed;
    if (remaining < 1800) break;

    const attemptBudget = attempt === 0 ? Math.min(firstAttemptMs, remaining) : remaining;
    try {
      const all = await runWithDeadline(() => fetchSinaBatch(CORE_SINA_META), attemptBudget, 'indices');
      const freshIndices = all.filter((it) => it && !US_IND_CODES.has(it.code));
      const freshUsInd = all.filter((it) => it && US_IND_CODES.has(it.code));
      if (hasUsableData(freshIndices)) {
        return {
          indices: mergeArrayFallback(freshIndices, prevIndices),
          usIndustry: mergeArrayFallback(freshUsInd, prevUsIndustry),
          status: { ok: true, ms: Date.now() - startedAt },
        };
      }
      throw new Error('empty result');
    } catch (err) {
      lastError = err;
      const leftAfter = totalBudgetMs - (Date.now() - startedAt);
      if (attempt === 0 && leftAfter >= 2200) {
        await new Promise((resolve) => setTimeout(resolve, 250));
      } else {
        break;
      }
    }
  }

  const message = String((lastError && lastError.message) || lastError);
  const hasPrev = hasUsableData(prevIndices);
  return {
    indices: hasPrev ? prevIndices : Array.isArray(prevIndices) ? prevIndices : [],
    usIndustry: Array.isArray(prevUsIndustry) ? prevUsIndustry : [],
    status: { ok: false, stale: hasPrev, ms: Date.now() - startedAt, error: message },
  };
}

/** 中证 38 行业抓取：支持终态 0ms 复用，失败时如实标记 stale 不伪装成功 */
async function collectCnIndustriesSource(prevCn, { totalBudgetMs = 9000, firstAttemptMs = 6000 } = {}) {
  const startedAt = Date.now();
  let lastError = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const elapsed = Date.now() - startedAt;
    const remaining = totalBudgetMs - elapsed;
    if (remaining < 1800) break;

    const attemptBudget = attempt === 0 ? Math.min(firstAttemptMs, remaining) : remaining;
    try {
      const res = await runWithDeadline(() => fetchCnIndustries(prevCn), attemptBudget, 'industries');
      if (res && hasUsableData(res.items)) {
        const merged = mergeArrayFallback(res.items, prevCn);
        return {
          value: merged,
          reused: Boolean(res.reused),
          tradeDate: getCompleteCnTradeDate(merged),
          status: { ok: true, cached: Boolean(res.reused), ms: Date.now() - startedAt },
        };
      }
      throw new Error('empty result');
    } catch (err) {
      lastError = err;
      const leftAfter = totalBudgetMs - (Date.now() - startedAt);
      if (attempt === 0 && leftAfter >= 2200) {
        await new Promise((resolve) => setTimeout(resolve, 300));
      } else {
        break;
      }
    }
  }

  const message = String((lastError && lastError.message) || lastError);
  const hasPrev = hasUsableData(prevCn);
  return {
    value: hasPrev ? prevCn : [],
    reused: false,
    tradeDate: hasPrev ? getCompleteCnTradeDate(prevCn) : '',
    status: { ok: false, stale: hasPrev, ms: Date.now() - startedAt, error: message },
  };
}

function canReuseLowFreq(previous, key, expectedCount, nowMs, forceAll) {
  if (forceAll || !previous) return false;
  if (!isCompleteArray(previous[key], expectedCount)) return false;
  const fetchedAt =
    previous.metaFetchedAt && typeof previous.metaFetchedAt[key] === 'number'
      ? previous.metaFetchedAt[key]
      : Date.parse(previous.generatedAt);
  const age = nowMs - fetchedAt;
  return Number.isFinite(age) && age >= 0 && age < LOW_FREQ_TTL_MS;
}

/** 并发抓取全部数据源：高频行情每次必实时直刷，月度宏观与历史日 K 在有效期内免重复请求以大幅提速 */
async function refreshSnapshot(previous, env, { forceAll = false, waitUntil } = {}) {
  const startMs = Date.now();
  const prevIndustries =
    previous && Array.isArray(previous.industries)
      ? previous.industries.filter((it) => it && VALID_INDUSTRY_CODES.has(it.code))
      : [];
  const prevCnIndustries = prevIndustries.filter((it) => VALID_CN_CODES.has(it.code));
  const prevUsIndustries = prevIndustries.filter((it) => US_IND_CODES.has(it.code));
  // 兼容旧快照：历史上中债存放在 previous.indices，切换统一曲线后并入 usbond 兜底池
  const prevBonds = [
    ...((previous && Array.isArray(previous.usbond) ? previous.usbond : [])),
    ...((previous && Array.isArray(previous.indices)
      ? previous.indices.filter((it) => it && it.group === 'bond')
      : [])),
  ];
  const prevFf = (previous && previous.fundflow) || {};
  const prevMetaFetchedAt = (previous && previous.metaFetchedAt) || {};

  const reuseUsMacro = canReuseLowFreq(previous, 'usmacro', MACRO_META.length, startMs, forceAll);
  const reusePce = canReuseLowFreq(previous, 'pce', PCE_META.length, startMs, forceAll);
  const cachedBarsEntry = forceAll ? null : await readCachedIndexBars(env, startMs);

  const [coreSina, indexBarsResult, usbond, usmacro, pce, cnIndustries, ffToday, ff5d, ff10d] = await Promise.all([
    collectCoreSina(previous && previous.indices, prevUsIndustries, {
      totalBudgetMs: 8500,
      firstAttemptMs: 5000,
    }),
    cachedBarsEntry
      ? Promise.resolve({ bars: cachedBarsEntry.bars, refreshed: false })
      : runWithDeadline(fetchIndexBars, 6500, 'indexBars')
          .then((bars) => ({ bars: bars || {}, refreshed: true }))
          .catch(() => ({ bars: (memIndexBars && memIndexBars.bars) || {}, refreshed: false })),
    collectSource('usbond', fetchUsBond, prevBonds.length ? prevBonds : null, {
      totalBudgetMs: 8000,
      firstAttemptMs: 5000,
    }),
    reuseUsMacro
      ? Promise.resolve({ value: previous.usmacro, status: { ok: true, cached: true, ms: 0 } })
      : collectSource('usmacro', fetchUsMacro, previous && previous.usmacro, {
          totalBudgetMs: 7500,
          firstAttemptMs: 5000,
        }),
    reusePce
      ? Promise.resolve({ value: previous.pce, status: { ok: true, cached: true, ms: 0 } })
      : collectSource('pce', fetchUsPce, previous && previous.pce, {
          totalBudgetMs: 7500,
          firstAttemptMs: 5000,
        }),
    collectCnIndustriesSource(prevCnIndustries, {
      totalBudgetMs: 9000,
      firstAttemptMs: 6000,
    }),
    collectSource('fundflow.today', () => fetchFundFlow('today'), prevFf.today, {
      totalBudgetMs: 8500,
      firstAttemptMs: 5500,
    }),
    collectSource('fundflow.5d', () => fetchFundFlow('5d'), prevFf['5d'], {
      totalBudgetMs: 8500,
      firstAttemptMs: 5500,
    }),
    collectSource('fundflow.10d', () => fetchFundFlow('10d'), prevFf['10d'], {
      totalBudgetMs: 8500,
      firstAttemptMs: 5500,
    }),
  ]);

  const sourceStatus = {
    indices: coreSina.status,
    usbond: usbond.status,
    usmacro: usmacro.status,
    pce: pce.status,
    industries: cnIndustries.status,
    fundflow: {
      today: ffToday.status,
      '5d': ff5d.status,
      '10d': ff10d.status,
    },
  };

  // 严格统计本次实时源真实抓取结果：所有实时直连源全军覆没时，绝不更新时间戳或写入 KV
  const liveStatuses = [
    coreSina.status,
    usbond.status,
    ffToday.status,
    ff5d.status,
    ff10d.status,
  ];
  const anyLiveSucceeded = liveStatuses.some((s) => s.ok === true);
  if (!anyLiveSucceeded) {
    const err = new Error('上游实时数据源均抓取失败');
    err.sourceStatus = sourceStatus;
    throw err;
  }

  const nowMs = Date.now();
  const indexBars = (indexBarsResult && indexBarsResult.bars) || {};
  if (
    indexBarsResult &&
    indexBarsResult.refreshed &&
    Object.keys(indexBars).length >= Math.min(PERF_CODES.length, 6)
  ) {
    const barEntry = { fetchedAt: nowMs, beijingDate: beijingDateOf(nowMs), bars: indexBars };
    memIndexBars = barEntry;
    await persistKv(env, waitUntil, INDEX_BARS_KEY, barEntry);
  }

  const rawIndices = coreSina.indices || [];
  const perfMap = computePerfMap(indexBars, rawIndices);
  const enrichedIndices = attachIndexPerf(rawIndices, perfMap, previous && previous.indices);

  // 按 INDUSTRY_META 固定顺序合并中证 38 行业与费城半导体
  const indByCode = new Map(
    [...(cnIndustries.value || []), ...(coreSina.usIndustry || [])]
      .filter((it) => it && it.code)
      .map((it) => [it.code, it])
  );
  const mergedIndustries = INDUSTRY_META.map((meta) => indByCode.get(meta.code) || { ...meta, error: 'no-data' });

  const metaFetchedAt = {
    usmacro:
      !reuseUsMacro && usmacro.status.ok && isCompleteArray(usmacro.value, MACRO_META.length)
        ? nowMs
        : prevMetaFetchedAt.usmacro || (previous ? Date.parse(previous.generatedAt) || nowMs : nowMs),
    pce:
      !reusePce && pce.status.ok && isCompleteArray(pce.value, PCE_META.length)
        ? nowMs
        : prevMetaFetchedAt.pce || (previous ? Date.parse(previous.generatedAt) || nowMs : nowMs),
  };

  const payload = {
    schemaVersion: 1,
    generatedAt: new Date(nowMs).toISOString(),
    generatedAtBeijing: beijingStamp(nowMs),
    indicesUpdatedAt: coreSina.status.ok
      ? new Date(nowMs).toISOString()
      : (previous && (previous.indicesUpdatedAt || previous.generatedAt)) || null,
    metaFetchedAt,
    sourceStatus,
    indices: enrichedIndices,
    usbond: usbond.value || [],
    usmacro: usmacro.value || [],
    pce: pce.value || [],
    industries: mergedIndustries,
    fundflow: {
      today: ffToday.value,
      '5d': ff5d.value,
      '10d': ff10d.value,
    },
  };

  const usable =
    ['indices', 'usbond', 'usmacro', 'pce', 'industries'].filter((k) =>
      hasUsableData(payload[k])
    ).length + (FF_RANGES.some((r) => hasUsableData(payload.fundflow[r])) ? 1 : 0);

  if (usable === 0) {
    const err = new Error('所有数据源均无有效数据');
    err.sourceStatus = sourceStatus;
    throw err;
  }

  memSnapshot = payload;
  await persistKv(env, waitUntil, SNAPSHOT_KEY, payload);
  return payload;
}

function jsonResponse(
  payload,
  { status = 200, cacheState = 'MISS', refreshState = 'ok', ageSec = 0, scope = 'all' } = {}
) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...CORS,
      'Content-Type': 'application/json; charset=utf-8',
      'X-EconRadar-Cache': cacheState,
      'X-EconRadar-Refresh': refreshState,
      'X-EconRadar-Age': String(Math.max(0, Math.round(ageSec))),
      'X-EconRadar-Scope': scope,
    },
  });
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS });
}

function hasFailedSource(snapshot) {
  const ss = snapshot && snapshot.sourceStatus;
  if (!ss || typeof ss !== 'object') return false;
  for (const val of Object.values(ss)) {
    if (!val || typeof val !== 'object') continue;
    if ('ok' in val) {
      if (val.ok === false) return true;
    } else {
      for (const sub of Object.values(val)) {
        if (sub && sub.ok === false) return true;
      }
    }
  }
  return false;
}

function isModuleFresh(entry, ttlMs, nowMs) {
  if (!entry || typeof entry.updatedAt !== 'number') return false;
  const age = nowMs - entry.updatedAt;
  return Number.isFinite(age) && age >= 0 && age < ttlMs;
}

/** 分域 1：核心实时行情（15 核心指数/外汇/大宗 + 费城半导体 + 周/月联动涨跌幅），仅 ~3.8KB */
async function handleScopeCore({ env, waitUntil, force, forceAll }) {
  const nowMs = Date.now();
  let cached = await readModuleCache(env, 'core');
  if (!cached) {
    const snap = await readCachedSnapshot(env);
    if (snap && Array.isArray(snap.indices)) {
      cached = {
        updatedAt: Date.parse(snap.indicesUpdatedAt || snap.generatedAt) || 0,
        indices: snap.indices,
        usIndustry: Array.isArray(snap.industries)
          ? snap.industries.filter((it) => it && US_IND_CODES.has(it.code))
          : [],
        sourceStatus: { indices: (snap.sourceStatus && snap.sourceStatus.indices) || { ok: true } },
      };
    }
  }

  const ageMs = cached ? nowMs - cached.updatedAt : Infinity;
  const prevFailed = cached ? hasFailedSource(cached) : false;

  if (!force && cached && isModuleFresh(cached, TTL_MS, nowMs)) {
    const iso = new Date(cached.updatedAt).toISOString();
    return jsonResponse(
      {
        schemaVersion: 1,
        scope: 'core',
        generatedAt: iso,
        generatedAtBeijing: beijingStamp(cached.updatedAt),
        indices: cached.indices,
        usIndustry: cached.usIndustry || [],
        sourceStatus: cached.sourceStatus || { indices: { ok: true, cached: true } },
      },
      { cacheState: 'HIT', refreshState: prevFailed ? 'partial' : 'hit', ageSec: ageMs / 1000, scope: 'core' }
    );
  }

  const cooldownMs = forceAll || prevFailed ? 0 : FORCE_COOLDOWN_MS;
  if (force && cooldownMs > 0 && cached && isModuleFresh(cached, cooldownMs, nowMs)) {
    const iso = new Date(cached.updatedAt).toISOString();
    return jsonResponse(
      {
        schemaVersion: 1,
        scope: 'core',
        generatedAt: iso,
        generatedAtBeijing: beijingStamp(cached.updatedAt),
        indices: cached.indices,
        usIndustry: cached.usIndustry || [],
        sourceStatus: cached.sourceStatus || { indices: { ok: true, cached: true } },
      },
      { cacheState: 'COOLDOWN', refreshState: 'cooldown', ageSec: ageMs / 1000, scope: 'core' }
    );
  }

  const cachedBarsEntry = forceAll ? null : await readCachedIndexBars(env, nowMs);
  const [coreSina, indexBarsResult] = await Promise.all([
    collectCoreSina(cached && cached.indices, cached && cached.usIndustry, {
      totalBudgetMs: 7500,
      firstAttemptMs: 4500,
    }),
    cachedBarsEntry
      ? Promise.resolve({ bars: cachedBarsEntry.bars, refreshed: false })
      : runWithDeadline(fetchIndexBars, 5500, 'indexBars')
          .then((bars) => ({ bars: bars || {}, refreshed: true }))
          .catch(() => ({ bars: (memIndexBars && memIndexBars.bars) || {}, refreshed: false })),
  ]);

  if (!coreSina.status.ok) {
    if (force || !cached || !hasUsableData(cached.indices)) {
      return jsonResponse(
        {
          scope: 'core',
          error: coreSina.status.error || '核心指数行情刷新失败',
          sourceStatus: { indices: coreSina.status },
          lastSuccessAt: cached && cached.updatedAt ? new Date(cached.updatedAt).toISOString() : null,
        },
        { status: 502, cacheState: 'ERROR', refreshState: 'failed', ageSec: 0, scope: 'core' }
      );
    }
    const iso = new Date(cached.updatedAt).toISOString();
    return jsonResponse(
      {
        schemaVersion: 1,
        scope: 'core',
        generatedAt: iso,
        generatedAtBeijing: beijingStamp(cached.updatedAt),
        indices: cached.indices,
        usIndustry: cached.usIndustry || [],
        sourceStatus: { indices: coreSina.status },
      },
      { cacheState: 'STALE', refreshState: 'failed', ageSec: ageMs / 1000, scope: 'core' }
    );
  }

  const finishMs = Date.now();
  const indexBars = (indexBarsResult && indexBarsResult.bars) || {};
  if (
    indexBarsResult &&
    indexBarsResult.refreshed &&
    Object.keys(indexBars).length >= Math.min(PERF_CODES.length, 6)
  ) {
    const barEntry = { fetchedAt: finishMs, beijingDate: beijingDateOf(finishMs), bars: indexBars };
    memIndexBars = barEntry;
    await persistKv(env, waitUntil, INDEX_BARS_KEY, barEntry);
  }

  const perfMap = computePerfMap(indexBars, coreSina.indices);
  const enrichedIndices = attachIndexPerf(coreSina.indices, perfMap, cached && cached.indices);
  const sourceStatus = { indices: coreSina.status };
  const entry = {
    updatedAt: finishMs,
    indices: enrichedIndices,
    usIndustry: coreSina.usIndustry || [],
    sourceStatus,
  };
  await writeModuleCache(env, waitUntil, 'core', entry);

  return jsonResponse(
    {
      schemaVersion: 1,
      scope: 'core',
      generatedAt: new Date(finishMs).toISOString(),
      generatedAtBeijing: beijingStamp(finishMs),
      indices: entry.indices,
      usIndustry: entry.usIndustry,
      sourceStatus,
    },
    { cacheState: force ? 'FORCE' : 'MISS', refreshState: 'ok', ageSec: 0, scope: 'core' }
  );
}

/** 分域 2：行业板块资金流向（today / 5d / 10d），仅 ~3.5KB */
async function handleScopeFundFlow({ env, waitUntil, force, forceAll }) {
  const nowMs = Date.now();
  let cached = await readModuleCache(env, 'fundflow');
  if (!cached) {
    const snap = await readCachedSnapshot(env);
    if (snap && snap.fundflow) {
      cached = {
        updatedAt: Date.parse(snap.generatedAt) || 0,
        fundflow: snap.fundflow,
        sourceStatus: { fundflow: (snap.sourceStatus && snap.sourceStatus.fundflow) || {} },
      };
    }
  }

  const ageMs = cached ? nowMs - cached.updatedAt : Infinity;
  const prevFailed = cached ? hasFailedSource(cached) : false;

  if (!force && cached && isModuleFresh(cached, TTL_MS, nowMs)) {
    const iso = new Date(cached.updatedAt).toISOString();
    return jsonResponse(
      {
        schemaVersion: 1,
        scope: 'fundflow',
        generatedAt: iso,
        generatedAtBeijing: beijingStamp(cached.updatedAt),
        fundflow: cached.fundflow,
        sourceStatus: cached.sourceStatus || { fundflow: {} },
      },
      { cacheState: 'HIT', refreshState: prevFailed ? 'partial' : 'hit', ageSec: ageMs / 1000, scope: 'fundflow' }
    );
  }

  const cooldownMs = forceAll || prevFailed ? 0 : FORCE_COOLDOWN_MS;
  if (force && cooldownMs > 0 && cached && isModuleFresh(cached, cooldownMs, nowMs)) {
    const iso = new Date(cached.updatedAt).toISOString();
    return jsonResponse(
      {
        schemaVersion: 1,
        scope: 'fundflow',
        generatedAt: iso,
        generatedAtBeijing: beijingStamp(cached.updatedAt),
        fundflow: cached.fundflow,
        sourceStatus: cached.sourceStatus || { fundflow: {} },
      },
      { cacheState: 'COOLDOWN', refreshState: 'cooldown', ageSec: ageMs / 1000, scope: 'fundflow' }
    );
  }

  const prevFf = (cached && cached.fundflow) || {};
  const [ffToday, ff5d, ff10d] = await Promise.all([
    collectSource('fundflow.today', () => fetchFundFlow('today'), prevFf.today, {
      totalBudgetMs: 8000,
      firstAttemptMs: 5000,
    }),
    collectSource('fundflow.5d', () => fetchFundFlow('5d'), prevFf['5d'], {
      totalBudgetMs: 8000,
      firstAttemptMs: 5000,
    }),
    collectSource('fundflow.10d', () => fetchFundFlow('10d'), prevFf['10d'], {
      totalBudgetMs: 8000,
      firstAttemptMs: 5000,
    }),
  ]);

  const sourceStatus = {
    fundflow: {
      today: ffToday.status,
      '5d': ff5d.status,
      '10d': ff10d.status,
    },
  };
  const anyLive = [ffToday.status, ff5d.status, ff10d.status].some((s) => s.ok === true);
  if (!anyLive) {
    if (force || !cached || !FF_RANGES.some((r) => hasUsableData(prevFf[r]))) {
      return jsonResponse(
        {
          scope: 'fundflow',
          error: '板块资金流向刷新失败',
          sourceStatus,
          lastSuccessAt: cached && cached.updatedAt ? new Date(cached.updatedAt).toISOString() : null,
        },
        { status: 502, cacheState: 'ERROR', refreshState: 'failed', ageSec: 0, scope: 'fundflow' }
      );
    }
    const iso = new Date(cached.updatedAt).toISOString();
    return jsonResponse(
      {
        schemaVersion: 1,
        scope: 'fundflow',
        generatedAt: iso,
        generatedAtBeijing: beijingStamp(cached.updatedAt),
        fundflow: prevFf,
        sourceStatus,
      },
      { cacheState: 'STALE', refreshState: 'failed', ageSec: ageMs / 1000, scope: 'fundflow' }
    );
  }

  const finishMs = Date.now();
  const entry = {
    updatedAt: finishMs,
    fundflow: {
      today: ffToday.value,
      '5d': ff5d.value,
      '10d': ff10d.value,
    },
    sourceStatus,
  };
  await writeModuleCache(env, waitUntil, 'fundflow', entry);

  return jsonResponse(
    {
      schemaVersion: 1,
      scope: 'fundflow',
      generatedAt: new Date(finishMs).toISOString(),
      generatedAtBeijing: beijingStamp(finishMs),
      fundflow: entry.fundflow,
      sourceStatus,
    },
    {
      cacheState: force ? 'FORCE' : 'MISS',
      refreshState: hasFailedSource(entry) ? 'partial' : 'ok',
      ageSec: 0,
      scope: 'fundflow',
    }
  );
}

/** 分域 3：中证 38 行业（支持 indDate 交易日比对免重传 26KB）+ 美国 PCE（60 分钟低频复用） */
async function handleScopeIndustries({ request, env, waitUntil, force, forceAll }) {
  const url = new URL(request.url);
  const reqIndDate = (url.searchParams.get('indDate') || '').trim();
  const nowMs = Date.now();

  let [cachedInd, cachedPce] = await Promise.all([
    readModuleCache(env, 'industries'),
    readModuleCache(env, 'pce'),
  ]);
  if (!cachedInd || !cachedPce) {
    const snap = await readCachedSnapshot(env);
    if (snap) {
      if (!cachedInd && Array.isArray(snap.industries)) {
        const cnOnly = snap.industries.filter((it) => it && VALID_CN_CODES.has(it.code));
        if (cnOnly.length) {
          cachedInd = {
            updatedAt: Date.parse(snap.generatedAt) || 0,
            items: cnOnly,
            tradeDate: getCompleteCnTradeDate(cnOnly),
          };
        }
      }
      if (!cachedPce && Array.isArray(snap.pce) && snap.pce.length) {
        const pceAt =
          (snap.metaFetchedAt && typeof snap.metaFetchedAt.pce === 'number' && snap.metaFetchedAt.pce) ||
          Date.parse(snap.generatedAt) ||
          0;
        cachedPce = { updatedAt: pceAt, items: snap.pce };
      }
    }
  }

  const prevCn = cachedInd && Array.isArray(cachedInd.items) ? cachedInd.items : [];
  const prevPce = cachedPce && Array.isArray(cachedPce.items) ? cachedPce.items : [];
  const reusePce =
    !forceAll &&
    cachedPce &&
    isCompleteArray(prevPce, PCE_META.length) &&
    isModuleFresh(cachedPce, LOW_FREQ_TTL_MS, nowMs);

  const [cnRes, pceRes] = await Promise.all([
    collectCnIndustriesSource(prevCn, { totalBudgetMs: 14000, firstAttemptMs: 9500 }),
    reusePce
      ? Promise.resolve({ value: prevPce, status: { ok: true, cached: true, ms: 0 } })
      : collectSource('pce', fetchUsPce, prevPce.length ? prevPce : null, {
          totalBudgetMs: 8500,
          firstAttemptMs: 5500,
        }),
  ]);

  const sourceStatus = {
    industries: cnRes.status,
    pce: pceRes.status,
  };

  if (!cnRes.status.ok && !pceRes.status.ok && (force || !hasUsableData(cnRes.value))) {
    return jsonResponse(
      {
        scope: 'industries',
        error: cnRes.status.error || '行业指数刷新失败',
        sourceStatus,
      },
      { status: 502, cacheState: 'ERROR', refreshState: 'failed', ageSec: 0, scope: 'industries' }
    );
  }

  const finishMs = Date.now();
  const cnTradeDate = cnRes.tradeDate || '';

  if (cnRes.status.ok && (!cnRes.reused || !cachedInd || !memModules.industries)) {
    await writeModuleCache(env, waitUntil, 'industries', {
      updatedAt: finishMs,
      items: cnRes.value,
      tradeDate: cnTradeDate,
    });
  }
  if (!reusePce && pceRes.status.ok && isCompleteArray(pceRes.value, PCE_META.length)) {
    await writeModuleCache(env, waitUntil, 'pce', {
      updatedAt: finishMs,
      items: pceRes.value,
    });
  }

  // 严格准确性校验：仅当本次状态 ok、全部 38 项完整无错且收盘交易日与客户端完全一致时，才省略 26KB 重复传输
  const cnUnchanged = Boolean(
    !forceAll &&
      cnRes.status.ok &&
      cnTradeDate &&
      reqIndDate &&
      reqIndDate === cnTradeDate
  );

  const body = {
    schemaVersion: 1,
    scope: 'industries',
    generatedAt: new Date(finishMs).toISOString(),
    generatedAtBeijing: beijingStamp(finishMs),
    cnUnchanged,
    cnTradeDate,
    pce: pceRes.value || [],
    sourceStatus: {
      industries: cnUnchanged ? { ...cnRes.status, unchanged: true } : cnRes.status,
      pce: pceRes.status,
    },
  };
  if (!cnUnchanged) {
    body.cnIndustries = cnRes.value || [];
  }

  return jsonResponse(body, {
    cacheState: cnUnchanged ? 'UNCHANGED' : force ? 'FORCE' : 'MISS',
    refreshState: hasFailedSource(body) ? 'partial' : 'ok',
    ageSec: 0,
    scope: 'industries',
  });
}

/** 分域 4：中美国债 + 美国宏观（浏览器直连东财异常时的服务端兜底通道），约 2.5KB */
async function handleScopeBondsMacro({ env, waitUntil, force, forceAll }) {
  const nowMs = Date.now();
  let [cachedBond, cachedMacro] = await Promise.all([
    readModuleCache(env, 'usbond'),
    readModuleCache(env, 'usmacro'),
  ]);
  if (!cachedBond || !cachedMacro) {
    const snap = await readCachedSnapshot(env);
    if (snap) {
      if (!cachedBond && Array.isArray(snap.usbond)) {
        cachedBond = { updatedAt: Date.parse(snap.generatedAt) || 0, items: snap.usbond };
      }
      if (!cachedMacro && Array.isArray(snap.usmacro)) {
        const macroAt =
          (snap.metaFetchedAt && typeof snap.metaFetchedAt.usmacro === 'number' && snap.metaFetchedAt.usmacro) ||
          Date.parse(snap.generatedAt) ||
          0;
        cachedMacro = { updatedAt: macroAt, items: snap.usmacro };
      }
    }
  }

  const prevBond = cachedBond && Array.isArray(cachedBond.items) ? cachedBond.items : [];
  const prevMacro = cachedMacro && Array.isArray(cachedMacro.items) ? cachedMacro.items : [];
  const reuseMacro =
    !forceAll &&
    cachedMacro &&
    isCompleteArray(prevMacro, MACRO_META.length) &&
    isModuleFresh(cachedMacro, LOW_FREQ_TTL_MS, nowMs);

  const [bondRes, macroRes] = await Promise.all([
    collectSource('usbond', fetchUsBond, prevBond.length ? prevBond : null, {
      totalBudgetMs: 7500,
      firstAttemptMs: 4500,
    }),
    reuseMacro
      ? Promise.resolve({ value: prevMacro, status: { ok: true, cached: true, ms: 0 } })
      : collectSource('usmacro', fetchUsMacro, prevMacro.length ? prevMacro : null, {
          totalBudgetMs: 7500,
          firstAttemptMs: 4500,
        }),
  ]);

  const sourceStatus = { usbond: bondRes.status, usmacro: macroRes.status };
  if (!bondRes.status.ok && !macroRes.status.ok && (force || !hasUsableData(bondRes.value))) {
    return jsonResponse(
      { scope: 'bonds_macro', error: '债券与宏观数据刷新失败', sourceStatus },
      { status: 502, cacheState: 'ERROR', refreshState: 'failed', ageSec: 0, scope: 'bonds_macro' }
    );
  }

  const finishMs = Date.now();
  if (bondRes.status.ok) {
    await writeModuleCache(env, waitUntil, 'usbond', { updatedAt: finishMs, items: bondRes.value });
  }
  if (!reuseMacro && macroRes.status.ok && isCompleteArray(macroRes.value, MACRO_META.length)) {
    await writeModuleCache(env, waitUntil, 'usmacro', { updatedAt: finishMs, items: macroRes.value });
  }

  const body = {
    schemaVersion: 1,
    scope: 'bonds_macro',
    generatedAt: new Date(finishMs).toISOString(),
    generatedAtBeijing: beijingStamp(finishMs),
    usbond: bondRes.value || [],
    usmacro: macroRes.value || [],
    sourceStatus,
  };
  return jsonResponse(body, {
    cacheState: force ? 'FORCE' : 'MISS',
    refreshState: hasFailedSource(body) ? 'partial' : 'ok',
    ageSec: 0,
    scope: 'bonds_macro',
  });
}

export async function onRequestGet({ request, env, waitUntil }) {
  const url = new URL(request.url);
  const scope = (url.searchParams.get('scope') || '').trim();
  const forceParam = url.searchParams.get('force');
  const forceAll = forceParam === 'all';
  const force = forceParam === '1' || forceAll;

  if (scope === 'core') {
    return handleScopeCore({ env, waitUntil, force, forceAll });
  }
  if (scope === 'fundflow') {
    return handleScopeFundFlow({ env, waitUntil, force, forceAll });
  }
  if (scope === 'industries') {
    return handleScopeIndustries({ request, env, waitUntil, force, forceAll });
  }
  if (scope === 'bonds_macro') {
    return handleScopeBondsMacro({ env, waitUntil, force, forceAll });
  }

  const cached = await readCachedSnapshot(env);
  const nowMs = Date.now();
  const ageMs = cached ? nowMs - Date.parse(cached.generatedAt) : Infinity;

  if (!force && cached && Number.isFinite(ageMs) && ageMs >= 0 && ageMs < TTL_MS) {
    return jsonResponse(cached, {
      cacheState: 'HIT',
      refreshState: hasFailedSource(cached) ? 'partial' : 'hit',
      ageSec: ageMs / 1000,
    });
  }
  // 强制刷新仅保留 3 秒防连点冷却；若上次有源失败则零冷却，允许立刻重试
  const cooldownMs = forceAll || hasFailedSource(cached) ? 0 : FORCE_COOLDOWN_MS;
  if (force && cooldownMs > 0 && cached && Number.isFinite(ageMs) && ageMs >= 0 && ageMs < cooldownMs) {
    return jsonResponse(cached, {
      cacheState: 'COOLDOWN',
      refreshState: 'cooldown',
      ageSec: ageMs / 1000,
    });
  }

  try {
    const fresh = await refreshSnapshot(cached, env, { forceAll, waitUntil });
    const freshAge = (Date.now() - Date.parse(fresh.generatedAt)) / 1000;
    return jsonResponse(fresh, {
      cacheState: force ? 'FORCE' : 'MISS',
      refreshState: hasFailedSource(fresh) ? 'partial' : 'ok',
      ageSec: freshAge,
    });
  } catch (err) {
    const message = String((err && err.message) || err);
    // force=1 请求失败时明确返回 502，避免把旧缓存伪装成刚刷新成功的最新数据
    if (force || !cached) {
      return jsonResponse(
        {
          error: message,
          sourceStatus: (err && err.sourceStatus) || null,
          lastSuccessAt: cached ? cached.generatedAt : null,
        },
        { status: 502, cacheState: 'ERROR', refreshState: 'failed', ageSec: 0 }
      );
    }
    return jsonResponse(cached, {
      cacheState: 'STALE',
      refreshState: 'failed',
      ageSec: ageMs / 1000,
    });
  }
}
