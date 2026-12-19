'use strict';

/**
 * EconRadar 按需实时数据 API（Cloudflare Pages Functions + KV）
 *
 * 规则：
 *   - 无人打开页面时零定时任务、零上游抓取；
 *   - GET /api/data          ：10 分钟内直接返回缓存快照（跨设备共享），满 10 分钟时当场抓取并刷新缓存；
 *   - GET /api/data?force=1  ：用户手动点「刷新」时绕过 10 分钟缓存强制抓取（30 秒内防连点冷却）。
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
const { fetchIndexBars, computePerfMap, attachIndexPerf } = indexPerfMod;
const { fetchUsBond } = usbondMod;
const { fetchUsMacro } = usmacroMod;
const { fetchUsPce } = uspceMod;
const { fetchIndustries, INDUSTRY_META } = industriesMod;
const { fetchFundFlow } = fundflowMod;

const VALID_INDUSTRY_CODES = new Set(INDUSTRY_META.map((m) => m.code));
const FF_RANGES = ['today', '5d', '10d'];

const SNAPSHOT_KEY = 'snapshot:latest:v1';
const TTL_MS = 10 * 60 * 1000;
const FORCE_COOLDOWN_MS = 30 * 1000;
const FORCE_RETRY_COOLDOWN_MS = 5 * 1000;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Expose-Headers': 'X-EconRadar-Cache, X-EconRadar-Age',
  'Cache-Control': 'no-store',
};

/** 同实例内存缓存与单飞锁：吸收 KV 最终一致性窗口并合并同刻并发请求 */
let memSnapshot = null;
let inflightRefresh = null;

function beijingStamp(ms) {
  const d = new Date(ms + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ` +
    `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`
  );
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

/** 数组源合并单条兜底：新结果中个别项失败时，从上次快照补回同 code 有效项，避免某张卡片闪现「暂无数据」 */
function mergeArrayFallback(freshList, prevList) {
  if (!Array.isArray(freshList) || !Array.isArray(prevList) || !prevList.length) return freshList;
  const prevMap = new Map(prevList.filter((it) => it && it.code && !it.error).map((it) => [it.code, it]));
  return freshList.map((item) => (item && item.error && prevMap.has(item.code) ? prevMap.get(item.code) : item));
}

/** 单源抓取：失败时短暂重试一次，仍失败则回退到上次快照中的对应部分 */
async function collectSource(name, fetchFn, prevValue) {
  const startedAt = Date.now();
  let lastError = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const data = await fetchFn();
      if (hasUsableData(data)) {
        const merged = Array.isArray(data) ? mergeArrayFallback(data, prevValue) : data;
        return { value: merged, status: { ok: true, ms: Date.now() - startedAt } };
      }
      throw new Error('empty result');
    } catch (err) {
      lastError = err;
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 500));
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

/** 并发抓取全部 6 组数据源（市场、行业、资金流向三页一次齐备） */
async function refreshSnapshot(previous, env) {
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

  const [indices, indexBars, usbond, usmacro, pce, industries, ffToday, ff5d, ff10d] = await Promise.all([
    collectSource('indices', fetchIndices, previous && previous.indices),
    fetchIndexBars().catch(() => ({})),
    collectSource('usbond', fetchUsBond, prevBonds.length ? prevBonds : null),
    collectSource('usmacro', fetchUsMacro, previous && previous.usmacro),
    collectSource('pce', fetchUsPce, previous && previous.pce),
    collectSource('industries', () => fetchIndustries(prevIndustries), prevIndustries),
    collectSource('fundflow.today', () => fetchFundFlow('today'), prevFf.today),
    collectSource('fundflow.5d', () => fetchFundFlow('5d'), prevFf['5d']),
    collectSource('fundflow.10d', () => fetchFundFlow('10d'), prevFf['10d']),
  ]);

  const rawIndices = indices.value || [];
  const perfMap = computePerfMap(indexBars, rawIndices);
  const enrichedIndices = attachIndexPerf(rawIndices, perfMap, previous && previous.indices);

  const nowMs = Date.now();
  const payload = {
    schemaVersion: 1,
    generatedAt: new Date(nowMs).toISOString(),
    generatedAtBeijing: beijingStamp(nowMs),
    sourceStatus: {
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
    },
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
    if (previous) return previous;
    throw new Error('所有数据源均抓取失败');
  }

  memSnapshot = payload;
  if (env && env.ORDER_KV) {
    try {
      await env.ORDER_KV.put(SNAPSHOT_KEY, JSON.stringify(payload));
    } catch (_) { /* 写入失败不阻断本次响应 */ }
  }
  return payload;
}

function jsonResponse(payload, { status = 200, cacheState = 'MISS', ageSec = 0 } = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...CORS,
      'Content-Type': 'application/json; charset=utf-8',
      'X-EconRadar-Cache': cacheState,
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

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const force = url.searchParams.get('force') === '1';

  const cached = await readCachedSnapshot(env);
  const nowMs = Date.now();
  const ageMs = cached ? nowMs - Date.parse(cached.generatedAt) : Infinity;

  if (!force && cached && Number.isFinite(ageMs) && ageMs >= 0 && ageMs < TTL_MS) {
    return jsonResponse(cached, { cacheState: 'HIT', ageSec: ageMs / 1000 });
  }
  const cooldownMs = hasFailedSource(cached) ? FORCE_RETRY_COOLDOWN_MS : FORCE_COOLDOWN_MS;
  if (force && cached && Number.isFinite(ageMs) && ageMs >= 0 && ageMs < cooldownMs) {
    return jsonResponse(cached, { cacheState: 'COOLDOWN', ageSec: ageMs / 1000 });
  }

  try {
    if (!inflightRefresh) {
      inflightRefresh = refreshSnapshot(cached, env).finally(() => {
        inflightRefresh = null;
      });
    }
    const fresh = await inflightRefresh;
    const freshAge = (Date.now() - Date.parse(fresh.generatedAt)) / 1000;
    return jsonResponse(fresh, { cacheState: force ? 'FORCE' : 'MISS', ageSec: freshAge });
  } catch (err) {
    if (cached) {
      return jsonResponse(cached, { cacheState: 'STALE', ageSec: ageMs / 1000 });
    }
    return jsonResponse(
      { error: String((err && err.message) || err) },
      { status: 502, cacheState: 'ERROR', ageSec: 0 }
    );
  }
}
