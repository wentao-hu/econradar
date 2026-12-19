'use strict';

/**
 * 核心 9 大指数周期涨跌幅数据源（近 1 周 / 近 1 月）
 *
 * 覆盖国内 4 指数（上证、沪深300、创业板指、科创50）与全球 5 指数（标普500、纳斯达克、道琼斯、日经225、恒生）。
 * 数据源策略（均已在本地与 Cloudflare 边缘实测通过）：
 *   - 国内 4 + 恒生 + 美股 3：首选腾讯财经日 K 接口（web.ifzq.gtimg.cn），失败回退东财 66.push2his；
 *   - 日经 225：首选 CNBC 3M 日线（ts-api.cnbc.com），失败依次回退 Yahoo Finance 与东财 66.push2his。
 *
 * 计算口径（按自然日回溯找锚定收盘价，避免休市/长假导致索引错位，盘中与实时价联动）：
 *   - 近 1 周（weekPct）：锚定 refDate - 7 天及之前最近一个交易日的收盘价；
 *   - 近 1 月（monthPct）：锚定 refDate - 30 天及之前最近一个交易日的收盘价。
 */

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const FETCH_TIMEOUT_MS = 6500;

const PERF_TARGETS = [
  { code: 'sh000001', qqKind: 'fq', qqCode: 'sh000001', emSecid: '1.000001' },
  { code: 'sh000300', qqKind: 'fq', qqCode: 'sh000300', emSecid: '1.000300' },
  { code: 'sz399006', qqKind: 'fq', qqCode: 'sz399006', emSecid: '0.399006' },
  { code: 'sh000688', qqKind: 'fq', qqCode: 'sh000688', emSecid: '1.000688' },
  { code: 'gb_inx', qqKind: 'us', qqCode: 'us.INX', emSecid: '100.SPX' },
  { code: 'gb_ixic', qqKind: 'us', qqCode: 'us.IXIC', emSecid: '100.NDX' },
  { code: 'gb_dji', qqKind: 'us', qqCode: 'us.DJI', emSecid: '100.DJIA' },
  { code: 'int_nikkei', cnbcSymbol: '.N225', yahooSymbol: '%5EN225', emSecid: '100.N225' },
  { code: 'rt_hkHSI', qqKind: 'fq', qqCode: 'hkHSI', emSecid: '100.HSI' },
];

function toFixedNumber(v, digits = 2) {
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(digits)) : null;
}

async function fetchJson(url, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': UA, ...headers },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** 腾讯财经日 K：每行 [date, open, close, high, low, volume] */
async function fetchQqBars(target) {
  const endpoint = target.qqKind === 'us' ? 'usfqkline' : 'fqkline';
  const url = `https://web.ifzq.gtimg.cn/appstock/app/${endpoint}/get?param=${target.qqCode},day,,,45,qfq`;
  const json = await fetchJson(url);
  const bucket = json && json.data && json.data[target.qqCode];
  const raw = (bucket && (bucket.day || bucket.qfqday)) || [];
  return raw
    .map((row) => ({ date: String(row[0] || '').slice(0, 10), close: Number(row[2]) }))
    .filter((b) => /^\d{4}-\d{2}-\d{2}$/.test(b.date) && Number.isFinite(b.close) && b.close > 0);
}

/** 东财日 K 兜底：每行 "YYYY-MM-DD,close" */
async function fetchEmBars(emSecid) {
  const url =
    `https://66.push2his.eastmoney.com/api/qt/stock/kline/get?secid=${emSecid}` +
    '&fields1=f1,f2&fields2=f51,f53&klt=101&fqt=0&end=20500101&lmt=45';
  const json = await fetchJson(url, { Referer: 'https://quote.eastmoney.com/' });
  const raw = (json && json.data && json.data.klines) || [];
  return raw
    .map((line) => {
      const [date, close] = String(line).split(',');
      return { date: String(date || '').slice(0, 10), close: Number(close) };
    })
    .filter((b) => /^\d{4}-\d{2}-\d{2}$/.test(b.date) && Number.isFinite(b.close) && b.close > 0);
}

/** CNBC 日线（日经 225 主源） */
async function fetchCnbcBars(symbol) {
  const url = `https://ts-api.cnbc.com/harmony/app/charts/3M.json?symbol=${encodeURIComponent(symbol)}`;
  const json = await fetchJson(url);
  const raw = (json && json.barData && json.barData.priceBars) || [];
  return raw
    .slice(-50)
    .map((b) => {
      const t = String(b.tradeTime || '');
      const date = t.length >= 8 ? `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}` : '';
      return { date, close: Number(b.close) };
    })
    .filter((b) => /^\d{4}-\d{2}-\d{2}$/.test(b.date) && Number.isFinite(b.close) && b.close > 0);
}

/** Yahoo Finance 日线（日经 225 备选） */
async function fetchYahooBars(yahooSymbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${yahooSymbol}?range=2mo&interval=1d`;
  const json = await fetchJson(url);
  const res = json && json.chart && json.chart.result && json.chart.result[0];
  const ts = (res && res.timestamp) || [];
  const closes = (res && res.indicators && res.indicators.quote && res.indicators.quote[0] && res.indicators.quote[0].close) || [];
  const out = [];
  for (let i = 0; i < ts.length; i += 1) {
    const close = Number(closes[i]);
    if (!Number.isFinite(close) || close <= 0) continue;
    const date = new Date(ts[i] * 1000).toISOString().slice(0, 10);
    out.push({ date, close });
  }
  return out;
}

async function fetchTargetBars(target) {
  if (target.qqCode) {
    try {
      const bars = await fetchQqBars(target);
      if (bars.length >= 6) return bars;
    } catch (_) { /* 切东财兜底 */ }
    return fetchEmBars(target.emSecid);
  }
  if (target.cnbcSymbol) {
    try {
      const bars = await fetchCnbcBars(target.cnbcSymbol);
      if (bars.length >= 6) return bars;
    } catch (_) { /* 切 Yahoo 兜底 */ }
    try {
      const bars = await fetchYahooBars(target.yahooSymbol);
      if (bars.length >= 6) return bars;
    } catch (_) { /* 切东财兜底 */ }
    return fetchEmBars(target.emSecid);
  }
  return fetchEmBars(target.emSecid);
}

function shiftDays(ymd, days) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

function extractYmd(timeStr) {
  if (typeof timeStr !== 'string') return '';
  const m = timeStr.match(/(\d{4})[-/](\d{2})[-/](\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
}

function findAnchorClose(bars, targetDate) {
  let hit = null;
  for (const bar of bars) {
    if (bar.date <= targetDate) hit = bar;
    else break;
  }
  return hit || bars[0] || null;
}

function computePerf(bars, liveItem) {
  if (!Array.isArray(bars) || bars.length < 2) return null;
  bars.sort((a, b) => a.date.localeCompare(b.date));
  const lastBar = bars[bars.length - 1];

  const livePrice = liveItem && !liveItem.error && Number.isFinite(Number(liveItem.price))
    ? Number(liveItem.price)
    : null;
  const liveDate = extractYmd(liveItem && liveItem.time);

  // 若实时价存在且日期不早于最新历史日 K，使用实时价联动计算周/月涨跌幅
  const useLive = livePrice != null && (!liveDate || liveDate >= lastBar.date);
  const curPrice = useLive ? livePrice : lastBar.close;
  const refDate = useLive && liveDate ? liveDate : lastBar.date;

  const weekAnchor = findAnchorClose(bars, shiftDays(refDate, 7));
  const monthAnchor = findAnchorClose(bars, shiftDays(refDate, 30));

  const pct = (base) =>
    base && base.close > 0 ? toFixedNumber(((curPrice - base.close) / base.close) * 100, 2) : null;

  return {
    weekPct: pct(weekAnchor),
    monthPct: pct(monthAnchor),
  };
}

/** 仅拉取 9 大核心指数的历史日 K 线映射，可与 fetchIndices 完全并行 */
async function fetchIndexBars() {
  const pairs = await Promise.all(
    PERF_TARGETS.map(async (target) => {
      try {
        const bars = await fetchTargetBars(target);
        return [target.code, bars];
      } catch (_) {
        return [target.code, null];
      }
    })
  );
  const out = {};
  for (const [code, bars] of pairs) {
    if (Array.isArray(bars) && bars.length >= 2) out[code] = bars;
  }
  return out;
}

/** 根据已拉取的历史日 K 线映射与实时行情数组计算周期涨跌幅字典 */
function computePerfMap(barsMap, liveIndices = []) {
  const liveMap = new Map(
    (Array.isArray(liveIndices) ? liveIndices : [])
      .filter((it) => it && it.code)
      .map((it) => [it.code, it])
  );
  const out = {};
  for (const target of PERF_TARGETS) {
    const bars = barsMap && barsMap[target.code];
    if (!Array.isArray(bars) || bars.length < 2) continue;
    const perf = computePerf([...bars], liveMap.get(target.code));
    if (perf && (perf.weekPct != null || perf.monthPct != null)) {
      out[target.code] = perf;
    }
  }
  return out;
}

/**
 * 并发拉取 9 大核心指数的近 1 周 / 近 1 月涨跌幅。
 * @param {Array} [liveIndices] 可选实时指数数组，用于盘中联动计算
 * @returns {Promise<Record<string, { weekPct: number|null, monthPct: number|null }>>}
 */
async function fetchIndexPerf(liveIndices = []) {
  const barsMap = await fetchIndexBars();
  return computePerfMap(barsMap, liveIndices);
}

/** 将周期涨跌幅合并回 indices 数组，缺失条目尝试沿用历史快照中的值 */
function attachIndexPerf(indices, perfMap, previousIndices = []) {
  if (!Array.isArray(indices)) return [];
  const prevMap = new Map(
    (Array.isArray(previousIndices) ? previousIndices : [])
      .filter((it) => it && it.code)
      .map((it) => [it.code, it])
  );
  return indices.map((item) => {
    if (!item || !item.code) return item;
    const fresh = perfMap && perfMap[item.code];
    const prev = prevMap.get(item.code);
    const weekPct =
      fresh && fresh.weekPct != null
        ? fresh.weekPct
        : prev && prev.weekPct != null
          ? prev.weekPct
          : undefined;
    const monthPct =
      fresh && fresh.monthPct != null
        ? fresh.monthPct
        : prev && prev.monthPct != null
          ? prev.monthPct
          : undefined;
    if (weekPct === undefined && monthPct === undefined) return item;
    return { ...item, weekPct, monthPct };
  });
}

module.exports = { fetchIndexBars, computePerfMap, fetchIndexPerf, attachIndexPerf, PERF_TARGETS };
