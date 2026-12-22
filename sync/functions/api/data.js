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

const { fetchIndices } = indicesMod;
const { fetchIndexBars, computePerfMap, attachIndexPerf, PERF_TARGETS } = indexPerfMod;
const { fetchUsBond } = usbondMod;
const { fetchUsMacro, MACRO_META } = usmacroMod;
const { fetchUsPce, PCE_META } = uspceMod;
const { fetchIndustries, INDUSTRY_META } = industriesMod;
const { fetchFundFlow } = fundflowMod;

const VALID_INDUSTRY_CODES = new Set(INDUSTRY_META.map((m) => m.code));
const PERF_CODES = PERF_TARGETS.map((t) => t.code);
const FF_RANGES = ['today', '5d', '10d'];

const SNAPSHOT_KEY = 'snapshot:latest:v1';
const INDEX_BARS_KEY = 'indexbars:latest:v1';
const TTL_MS = 10 * 60 * 1000;
const FORCE_COOLDOWN_MS = 3 * 1000;
const LOW_FREQ_TTL_MS = 60 * 60 * 1000;
const INDEX_BARS_TTL_MS = 60 * 60 * 1000;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Expose-Headers': 'X-EconRadar-Cache, X-EconRadar-Age, X-EconRadar-Refresh',
  'Cache-Control': 'no-store',
};

/** 同实例内存缓存与单飞锁：吸收 KV 最终一致性窗口并合并同刻并发请求 */
let memSnapshot = null;
let memIndexBars = null;
let inflightRefresh = null;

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
      : null;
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

  const [indices, indexBarsResult, usbond, usmacro, pce, industries, ffToday, ff5d, ff10d] = await Promise.all([
    collectSource('indices', fetchIndices, previous && previous.indices, {
      totalBudgetMs: 9000,
      firstAttemptMs: 5500,
    }),
    cachedBarsEntry
      ? Promise.resolve({ bars: cachedBarsEntry.bars, refreshed: false })
      : runWithDeadline(fetchIndexBars, 7000, 'indexBars')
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
    collectSource('industries', () => fetchIndustries(prevIndustries), prevIndustries, {
      totalBudgetMs: 9000,
      firstAttemptMs: 6000,
    }),
    collectSource('fundflow.today', () => fetchFundFlow('today'), prevFf.today, {
      totalBudgetMs: 9000,
      firstAttemptMs: 6000,
    }),
    collectSource('fundflow.5d', () => fetchFundFlow('5d'), prevFf['5d'], {
      totalBudgetMs: 9000,
      firstAttemptMs: 6000,
    }),
    collectSource('fundflow.10d', () => fetchFundFlow('10d'), prevFf['10d'], {
      totalBudgetMs: 9000,
      firstAttemptMs: 6000,
    }),
  ]);

  const sourceStatus = {
    indices: indices.status,
    usbond: usbond.status,
    usmacro: usmacro.status,
    pce: pce.status,
    industries: industries.status,
    fundflow: {
      today: ffToday.status,
      '5d': ff5d.status,
      '10d': ff10d.status,
    },
  };

  // 严格统计本次实时源真实抓取结果（排除内部自带旧值回退的 industries，防止全网中断时被旧行业快照伪装成功）：
  // 所有实时直连源全军覆没时，绝不更新时间戳或写入 KV，直接抛错让前端明确展示「刷新失败」
  const liveStatuses = [
    indices.status,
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

  const rawIndices = indices.value || [];
  const perfMap = computePerfMap(indexBars, rawIndices);
  const enrichedIndices = attachIndexPerf(rawIndices, perfMap, previous && previous.indices);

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
    indicesUpdatedAt: indices.status.ok
      ? new Date(nowMs).toISOString()
      : (previous && (previous.indicesUpdatedAt || previous.generatedAt)) || null,
    metaFetchedAt,
    sourceStatus,
    indices: enrichedIndices,
    usbond: usbond.value || [],
    usmacro: usmacro.value || [],
    pce: pce.value || [],
    industries: industries.value || [],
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
  { status = 200, cacheState = 'MISS', refreshState = 'ok', ageSec = 0 } = {}
) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...CORS,
      'Content-Type': 'application/json; charset=utf-8',
      'X-EconRadar-Cache': cacheState,
      'X-EconRadar-Refresh': refreshState,
      'X-EconRadar-Age': String(Math.max(0, Math.round(ageSec))),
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

export async function onRequestGet({ request, env, waitUntil }) {
  const url = new URL(request.url);
  const forceParam = url.searchParams.get('force');
  const forceAll = forceParam === 'all';
  const force = forceParam === '1' || forceAll;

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
    if (!inflightRefresh) {
      inflightRefresh = refreshSnapshot(cached, env, { forceAll, waitUntil }).finally(() => {
        inflightRefresh = null;
      });
    }
    const fresh = await inflightRefresh;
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
