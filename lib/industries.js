'use strict';

/**
 * 行业指数数据源（共 39 个：38 个中证行业/主题 + 1 个美国行业）
 *
 * - 中证行业/主题（38 个）：完整覆盖 36 个中证全指行业指数（原 31 个 + 补齐能源/软件开发/
 *   公用事业/房地产/农牧渔 5 个核心行业）+ 2 个中证热门主题（机器人 H30590、SSH黄金股票 931238）。
 *   全部走中证官网详情页「导出行情」批量接口 /exportExcel/downloadindex-perf，
 *   单次 HTTP POST 即可一次性取回全部 38 个指数近 55 个自然日收盘价、涨跌幅与成交金额（.xlsx），
 *   用 Node 内置 zlib 零依赖解析，既规避 WAF 风控，又零额外请求按自然日回溯（-7 天 / -30 天，
 *   与 lib/indexperf.js 核心指数口径完全一致）算出近 1 周/近 1 月涨跌幅、成交额与走势序列。
 *
 * - 美国行业（1 个）：仅保留费城半导体指数（gb_sox），走新浪财经美股实时行情。
 */

const zlib = require('zlib');
const { parseRecord } = require('./indices');

const SINA_HQ_URL = 'https://hq.sinajs.cn/list=';
const CSINDEX_EXPORT_URL =
  'https://www.csindex.com.cn/csindex-home/exportExcel/downloadindex-perf?language=CH';

/** 单次行情请求超时（批量导出 38 个指数 55 天实测约 0.8~1.5s，预留充裕冗余） */
const FETCH_TIMEOUT_MS = 18000;
/** 往前追溯自然日天数（覆盖 30 自然日回溯 + 春节/国庆长假冗余，确保必有锚定交易日） */
const CSINDEX_LOOKBACK_DAYS = 55;
/** 进程内收盘防抖缓存有效期（Electron 端短时间连续点击刷新时防重拉；已达当日/周五终态则直接复用） */
const CN_CACHE_TTL_MS = 2 * 60 * 1000;

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/vnd.ms-excel, application/json, text/plain, */*',
};

function csindexUrl(code) {
  // 中证官网为 hash 路由；路径式地址（/zh-CN/indices/index-detail/xxx）会落到首页
  return `https://www.csindex.com.cn/#/indices/family/detail?indexCode=${code}`;
}

/** 行业大类分组（7 大主线，覆盖 38 个中证行业/主题，手机端与「全部」组成 4×2 两行直出） */
const SECTOR_GROUPS = [
  { key: 'tech', label: '科技通信' },
  { key: 'mfg', label: '高端制造' },
  { key: 'cons', label: '大消费' },
  { key: 'med', label: '医药医疗' },
  { key: 'mat', label: '能源材料' },
  { key: 'fin', label: '金融地产' },
  { key: 'util', label: '公用服务' },
];

/**
 * 行业指数元数据：分组、行业大类、展示名、跳转详情页
 * cnIndex = 中证行业与主题（38 个），usIndustry = 美国行业（1 个）
 */
const INDUSTRY_META = [
  // ---- 一、科技通信（6 个） ----
  { code: '932139', group: 'cnIndex', sectorGroup: 'tech', name: '半导体', url: csindexUrl('932139') },
  { code: '932138', group: 'cnIndex', sectorGroup: 'tech', name: '电子', url: csindexUrl('932138') },
  { code: '932094', group: 'cnIndex', sectorGroup: 'tech', name: '软件开发', url: csindexUrl('932094') },
  { code: '932142', group: 'cnIndex', sectorGroup: 'tech', name: '传媒', url: csindexUrl('932142') },
  { code: '932141', group: 'cnIndex', sectorGroup: 'tech', name: '通信设服', url: csindexUrl('932141') },
  { code: '932140', group: 'cnIndex', sectorGroup: 'tech', name: '电信服务', url: csindexUrl('932140') },

  // ---- 二、高端制造（6 个） ----
  { code: '932118', group: 'cnIndex', sectorGroup: 'mfg', name: '电力设备', url: csindexUrl('932118') },
  { code: '931528', group: 'cnIndex', sectorGroup: 'mfg', name: '光伏设备', url: csindexUrl('931528') },
  { code: '932123', group: 'cnIndex', sectorGroup: 'mfg', name: '汽车汽配', url: csindexUrl('932123') },
  { code: '932119', group: 'cnIndex', sectorGroup: 'mfg', name: '机械制造', url: csindexUrl('932119') },
  { code: 'H30590', group: 'cnIndex', sectorGroup: 'mfg', name: '机器人', url: csindexUrl('H30590') },
  { code: '932116', group: 'cnIndex', sectorGroup: 'mfg', name: '航空航天与国防', url: csindexUrl('932116') },

  // ---- 三、大消费（7 个） ----
  { code: '932128', group: 'cnIndex', sectorGroup: 'cons', name: '食品饮料烟草', url: csindexUrl('932128') },
  { code: '930910', group: 'cnIndex', sectorGroup: 'cons', name: '农牧渔', url: csindexUrl('930910') },
  { code: '932130', group: 'cnIndex', sectorGroup: 'cons', name: '家庭用品', url: csindexUrl('932130') },
  { code: '932124', group: 'cnIndex', sectorGroup: 'cons', name: '耐用消费品', url: csindexUrl('932124') },
  { code: '932125', group: 'cnIndex', sectorGroup: 'cons', name: '服装珠宝', url: csindexUrl('932125') },
  { code: '932126', group: 'cnIndex', sectorGroup: 'cons', name: '消费者服务', url: csindexUrl('932126') },
  { code: '932127', group: 'cnIndex', sectorGroup: 'cons', name: '零售', url: csindexUrl('932127') },

  // ---- 四、医药医疗（2 个） ----
  { code: '932132', group: 'cnIndex', sectorGroup: 'med', name: '医药', url: csindexUrl('932132') },
  { code: '932131', group: 'cnIndex', sectorGroup: 'med', name: '医疗', url: csindexUrl('932131') },

  // ---- 五、能源材料（7 个） ----
  { code: '000986', group: 'cnIndex', sectorGroup: 'mat', name: '全指能源', url: csindexUrl('000986') },
  { code: '932112', group: 'cnIndex', sectorGroup: 'mat', name: '有色金属', url: csindexUrl('932112') },
  { code: '932113', group: 'cnIndex', sectorGroup: 'mat', name: '钢铁', url: csindexUrl('932113') },
  { code: '931238', group: 'cnIndex', sectorGroup: 'mat', name: 'SSH黄金股票', url: csindexUrl('931238') },
  { code: '932111', group: 'cnIndex', sectorGroup: 'mat', name: '化工', url: csindexUrl('932111') },
  { code: '932114', group: 'cnIndex', sectorGroup: 'mat', name: '非金属材料', url: csindexUrl('932114') },
  { code: '932115', group: 'cnIndex', sectorGroup: 'mat', name: '造纸与包装', url: csindexUrl('932115') },

  // ---- 六、金融地产（6 个） ----
  { code: '932133', group: 'cnIndex', sectorGroup: 'fin', name: '银行', url: csindexUrl('932133') },
  { code: '932135', group: 'cnIndex', sectorGroup: 'fin', name: '资本市场', url: csindexUrl('932135') },
  { code: '932136', group: 'cnIndex', sectorGroup: 'fin', name: '保险', url: csindexUrl('932136') },
  { code: '932134', group: 'cnIndex', sectorGroup: 'fin', name: '其他金融', url: csindexUrl('932134') },
  { code: '931775', group: 'cnIndex', sectorGroup: 'fin', name: '房地产', url: csindexUrl('931775') },
  { code: '932117', group: 'cnIndex', sectorGroup: 'fin', name: '建筑装饰', url: csindexUrl('932117') },

  // ---- 七、公用服务（4 个） ----
  { code: '000995', group: 'cnIndex', sectorGroup: 'util', name: '全指公用', url: csindexUrl('000995') },
  { code: '932120', group: 'cnIndex', sectorGroup: 'util', name: '环保', url: csindexUrl('932120') },
  { code: '932122', group: 'cnIndex', sectorGroup: 'util', name: '交通运输', url: csindexUrl('932122') },
  { code: '932121', group: 'cnIndex', sectorGroup: 'util', name: '商业服务', url: csindexUrl('932121') },

  // ---- 美国行业（1 个） ----
  {
    code: 'gb_sox',
    group: 'usIndustry',
    name: '费城半导体',
    url: 'https://stock.finance.sina.com.cn/usstock/quotes/.SOX.html',
  },
];

const CN_INDEX_META = INDUSTRY_META.filter((m) => m.group === 'cnIndex');
const US_INDUSTRY_META = INDUSTRY_META.filter((m) => m.group === 'usIndustry');

/** 进程内中证行业缓存：{ at, items } */
let cnCache = null;

function toFixedNumber(v, digits = 2) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Number(n.toFixed(digits));
}

/** 显式北京时间 YYYYMMDD */
function fmtBeijingYmd(ms) {
  const d = new Date(ms + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`;
}

/** "20261218" -> "2026-12-18 收盘" */
function fmtCloseTime(ymd) {
  const s = String(ymd || '').replace(/\D/g, '');
  if (s.length !== 8) return '收盘';
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} 收盘`;
}

/** YYYYMMDD 往前推 days 个自然日，返回 YYYYMMDD */
function shiftYmd(ymd, days) {
  const d = new Date(`${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10).replace(/-/g, '');
}

/** 在升序交易日序列中找到 <= targetYmd 的最近交易日下标（与 lib/indexperf.js 口径完全一致） */
function findAnchorIndex(list, targetYmd) {
  let hitIdx = -1;
  for (let i = 0; i < list.length; i += 1) {
    if (list[i].date <= targetYmd) hitIdx = i;
    else break;
  }
  return hitIdx >= 0 ? hitIdx : 0;
}

/** 从历史项 time（"2026-12-18 收盘"）提取 YYYYMMDD */
function extractTradeDate(item) {
  if (!item || typeof item.time !== 'string') return '';
  const m = item.time.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}${m[2]}${m[3]}` : '';
}

/**
 * 判断历史快照的中证收盘数据是否已是当前肯定不会再更新的终态：
 * 1) 全部 31 项齐备且日期已等于北京时间今日（当日收盘已发布）；
 * 2) 周末（周六/周日）且全部 31 项日期已等于刚刚结束的周五。
 * 满足时可直接复用，节省不必要的官网请求。
 */
function canReuseCnSnapshot(prevMap, nowMs) {
  const bj = new Date(nowMs + 8 * 3600 * 1000);
  const today = fmtBeijingYmd(nowMs);
  const dow = bj.getUTCDay(); // 0=周日, 6=周六
  const friday =
    dow === 6
      ? fmtBeijingYmd(nowMs - 86400 * 1000)
      : dow === 0
        ? fmtBeijingYmd(nowMs - 2 * 86400 * 1000)
        : '';

  for (const meta of CN_INDEX_META) {
    const prev = prevMap.get(meta.code);
    const d = extractTradeDate(prev);
    if (!d) return false;
    // 升级为自然日回溯（-7 天 / -30 天）口径：防止沿用旧 5/20 交易日快照
    if (
      prev.perfMode !== 'calendar' ||
      !Array.isArray(prev.series) ||
      prev.series.length < 2 ||
      !Number.isInteger(prev.weekSeriesLen) ||
      prev.weekSeriesLen < 2 ||
      prev.weekPct == null ||
      prev.monthPct == null
    ) {
      return false;
    }
    const isFresh = d >= today || (friday && d >= friday);
    if (!isFresh) return false;
  }
  return true;
}

/** 带超时的 fetch；返回 Response */
async function fetchWithTimeout(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('行业行情接口请求超时，请稍后重试');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** 解码基础 XML 实体 */
function decodeXml(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * 零依赖读取 ZIP 内指定 XML 文件（基于 Central Directory，兼容 Java SXSSF 流式 data descriptor）。
 */
function unzipEntries(buf, matcher) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('中证导出数据不是有效的 ZIP/XLSX 文件');

  const count = buf.readUInt16LE(eocd + 10);
  let pos = buf.readUInt32LE(eocd + 16);
  const out = {};

  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOff = buf.readUInt32LE(pos + 42);
    const name = buf.toString('utf8', pos + 46, pos + 46 + nameLen);
    pos += 46 + nameLen + extraLen + commentLen;

    if (!matcher(name)) continue;
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const slice = buf.subarray(start, start + compSize);
    const raw = method === 0 ? slice : zlib.inflateRawSync(slice);
    out[name] = raw.toString('utf8');
  }
  return out;
}

/** 解析中证批量导出 .xlsx 的首张工作表，返回二维表行数组（按列字母映射为对象） */
function parseXlsxRows(buf) {
  const entries = unzipEntries(
    buf,
    (name) => name === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/i.test(name)
  );
  const sheetKey = Object.keys(entries)
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort()[0];
  if (!sheetKey) throw new Error('中证导出 XLSX 缺少工作表');

  const shared = [];
  if (entries['xl/sharedStrings.xml']) {
    const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let m;
    while ((m = siRe.exec(entries['xl/sharedStrings.xml'])) !== null) {
      const texts = [...m[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => decodeXml(t[1]));
      shared.push(texts.join(''));
    }
  }

  const rows = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
  let rm;
  while ((rm = rowRe.exec(entries[sheetKey])) !== null) {
    const cells = {};
    let cm;
    cellRe.lastIndex = 0;
    while ((cm = cellRe.exec(rm[1])) !== null) {
      const attrs = cm[1];
      const inner = cm[2];
      const refM = attrs.match(/\br="([A-Z]+)\d+"/);
      if (!refM) continue;
      const col = refM[1];
      const typeM = attrs.match(/\bt="([^"]+)"/);
      const type = typeM ? typeM[1] : '';

      let val = '';
      if (type === 'inlineStr') {
        val = [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)]
          .map((t) => decodeXml(t[1]))
          .join('');
      } else {
        const vm = inner.match(/<v>([\s\S]*?)<\/v>/);
        if (vm) {
          val = type === 's' ? shared[Number(vm[1])] || '' : decodeXml(vm[1]);
        }
      }
      cells[col] = val.trim();
    }
    if (Object.keys(cells).length) rows.push(cells);
  }
  return rows;
}

/** 构造历史有效项映射（仅收录当前 INDUSTRY_META 中无 error 的条目） */
function buildPrevMap(previousItems) {
  const validCodes = new Set(INDUSTRY_META.map((m) => m.code));
  const map = new Map();
  if (!Array.isArray(previousItems)) return map;
  for (const item of previousItems) {
    if (
      item &&
      validCodes.has(item.code) &&
      !item.error &&
      Number.isFinite(Number(item.price)) &&
      Number.isFinite(Number(item.changePct))
    ) {
      map.set(item.code, item);
    }
  }
  return map;
}

/** 中证行业（31 个）：单次 POST 批量导出 XLSX，全量解析最新交易日收盘数据 */
async function fetchCnIndex(prevMap) {
  const nowMs = Date.now();
  if (cnCache) {
    const cacheMap = buildPrevMap(cnCache.items);
    if (nowMs - cnCache.at < CN_CACHE_TTL_MS || canReuseCnSnapshot(cacheMap, nowMs)) {
      return cnCache.items;
    }
  }
  if (canReuseCnSnapshot(prevMap, nowMs)) {
    return CN_INDEX_META.map((meta) => ({ ...prevMap.get(meta.code), ...meta }));
  }

  const startDate = fmtBeijingYmd(nowMs - CSINDEX_LOOKBACK_DAYS * 86400 * 1000);
  const endDate = fmtBeijingYmd(nowMs);
  const payload = CN_INDEX_META.map((m) => ({ startDate, endDate, indexCode: m.code }));

  const res = await fetchWithTimeout(CSINDEX_EXPORT_URL, {
    method: 'POST',
    headers: {
      ...BROWSER_HEADERS,
      Referer: 'https://www.csindex.com.cn/',
      'Content-Type': 'application/json;charset=UTF-8',
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`中证行业导出接口响应异常: HTTP ${res.status}`);

  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
    throw new Error('中证行业导出接口返回非 XLSX 内容');
  }

  const rows = parseXlsxRows(buf);
  if (rows.length < 2) throw new Error('中证行业导出表为空');

  // 按表头动态定位列字母，防止列序微调导致解析错位
  const header = rows[0];
  const findCol = (re, fallback) =>
    Object.keys(header).find((k) => re.test(header[k])) || fallback;
  const colDate = findCol(/日期|Date/i, 'A');
  const colCode = findCol(/指数代码|Index Code/i, 'B');
  const colClose = findCol(/收盘|Close/i, 'J');
  const colChange = findCol(/^涨跌(?!幅)|^涨跌Change/i, 'K');
  const colChangePct = findCol(/涨跌幅|Change\(%\)/i, 'L');
  const colTurnover = findCol(/成交金额|Turnover/i, 'N');

  // 每个代码按交易日升序保存全部有效收盘与成交额，用于按自然日回溯算近1周/近1月涨跌与走势
  const seriesByCode = new Map();
  for (let i = 1; i < rows.length; i += 1) {
    const r = rows[i];
    const code = r[colCode];
    const date = (r[colDate] || '').replace(/\D/g, '');
    const close = toFixedNumber(r[colClose], 2);
    if (!code || date.length !== 8 || close == null) continue;
    if (!seriesByCode.has(code)) seriesByCode.set(code, []);
    seriesByCode.get(code).push({
      date,
      close,
      change: r[colChange] !== '' && r[colChange] != null ? toFixedNumber(r[colChange], 2) : null,
      changePct:
        r[colChangePct] !== '' && r[colChangePct] != null
          ? toFixedNumber(r[colChangePct], 2)
          : null,
      turnoverYi:
        r[colTurnover] !== '' && r[colTurnover] != null
          ? toFixedNumber(r[colTurnover], 1)
          : null,
    });
  }

  const calcPct = (latestClose, baseClose) => {
    if (!Number.isFinite(latestClose) || !Number.isFinite(baseClose) || baseClose <= 0) return null;
    return toFixedNumber(((latestClose - baseClose) / baseClose) * 100, 2);
  };

  const items = CN_INDEX_META.map((meta) => {
    const list = seriesByCode.get(meta.code);
    if (list && list.length) {
      list.sort((a, b) => a.date.localeCompare(b.date));
      const latest = list[list.length - 1];
      const prev = list.length >= 2 ? list[list.length - 2] : null;
      const change =
        latest.change != null
          ? latest.change
          : prev
            ? toFixedNumber(latest.close - prev.close, 2)
            : null;
      const changePct =
        latest.changePct != null
          ? latest.changePct
          : prev && prev.close > 0
            ? toFixedNumber(((latest.close - prev.close) / prev.close) * 100, 2)
            : null;
      // 与 lib/indexperf.js 对齐：锚定 latest - 7 天 / - 30 天及之前最近交易日收盘价，
      // 走势序列从近1月锚点起至最新日，并记录近1周区间点数，保证曲线首尾与周/月涨跌幅严格一致
      const weekIdx = list.length >= 2 ? findAnchorIndex(list, shiftYmd(latest.date, 7)) : 0;
      const monthIdx = list.length >= 2 ? findAnchorIndex(list, shiftYmd(latest.date, 30)) : 0;
      const monthSlice = list.slice(monthIdx);
      if (changePct != null) {
        return {
          ...meta,
          price: latest.close,
          change,
          changePct,
          weekPct: list.length >= 2 ? calcPct(latest.close, list[weekIdx].close) : null,
          monthPct: list.length >= 2 ? calcPct(latest.close, list[monthIdx].close) : null,
          turnoverYi: latest.turnoverYi,
          series: monthSlice.map((p) => p.close),
          seriesDates: monthSlice.map((p) => `${p.date.slice(4, 6)}-${p.date.slice(6, 8)}`),
          weekSeriesLen: list.length - weekIdx,
          perfMode: 'calendar',
          time: fmtCloseTime(latest.date),
        };
      }
    }
    const prev = prevMap.get(meta.code);
    return prev ? { ...prev, ...meta } : { ...meta, error: 'no-data' };
  });

  if (items.every((it) => !it.error)) cnCache = { at: nowMs, items };
  return items;
}

/** 解析新浪批量返回文本，按元数据顺序匹配 */
function parseSinaRecords(metas, text) {
  const map = new Map();
  const re = /hq_str_(\w+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(text)) !== null) map.set(m[1], m[2]);
  return metas.map((meta) => {
    const raw = map.get(meta.code);
    if (!raw) return { ...meta, error: 'no-data' };
    const parsed = parseRecord(meta.code, raw.split(','));
    if (!parsed) return { ...meta, error: 'parse-failed' };
    return { ...meta, ...parsed };
  });
}

/** 美国行业（费城半导体）：新浪美股实时行情 */
async function fetchUsIndustries(prevMap) {
  const codes = US_INDUSTRY_META.map((m) => m.code).join(',');
  const res = await fetchWithTimeout(SINA_HQ_URL + codes, {
    headers: {
      Referer: 'https://finance.sina.com.cn',
      'User-Agent': BROWSER_HEADERS['User-Agent'],
    },
  });
  if (!res.ok) throw new Error(`行业行情接口响应异常: HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  return parseSinaRecords(US_INDUSTRY_META, new TextDecoder('gbk').decode(buf)).map((item) => {
    if (!item.error) return item;
    const prev = prevMap.get(item.code);
    return prev ? { ...prev, name: item.name, url: item.url, group: item.group } : item;
  });
}

/** 检查 38 个中证行业是否完整齐备且具有一致的最新交易日；一致时返回 "YYYY-MM-DD"，否则返回 "" */
function getCompleteCnTradeDate(items) {
  if (!Array.isArray(items) || items.length < CN_INDEX_META.length) return '';
  const byCode = new Map(items.filter((it) => it && it.code).map((it) => [it.code, it]));
  let commonDate = '';
  for (const meta of CN_INDEX_META) {
    const it = byCode.get(meta.code);
    if (
      !it ||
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
    const ymd = extractTradeDate(it);
    if (!ymd) return '';
    const iso = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
    if (!commonDate) commonDate = iso;
    else if (commonDate !== iso) return '';
  }
  return commonDate;
}

/** 仅拉取 38 个中证行业收盘行情（失败如实抛错，不静默回退旧快照，供分阶段刷新精准感知状态） */
async function fetchCnIndustries(previousItems) {
  const prevMap = buildPrevMap(Array.isArray(previousItems) ? previousItems : null);
  const nowMs = Date.now();
  if (cnCache) {
    const cacheMap = buildPrevMap(cnCache.items);
    if (nowMs - cnCache.at < CN_CACHE_TTL_MS || canReuseCnSnapshot(cacheMap, nowMs)) {
      return {
        items: cnCache.items,
        reused: true,
        tradeDate: getCompleteCnTradeDate(cnCache.items),
      };
    }
  }
  if (canReuseCnSnapshot(prevMap, nowMs)) {
    const items = CN_INDEX_META.map((meta) => ({ ...prevMap.get(meta.code), ...meta }));
    return {
      items,
      reused: true,
      tradeDate: getCompleteCnTradeDate(items),
    };
  }
  const items = await fetchCnIndex(prevMap);
  return {
    items,
    reused: false,
    tradeDate: getCompleteCnTradeDate(items),
  };
}

/**
 * 拉取全部行业指数数据（38 个中证行业 + 1 个美国行业）；单个分组失败不影响其他分组。
 * @param {Array} [previousItems] 可选历史快照（如 collect.js 传入），用于终态复用与单条回退。
 */
async function fetchIndustries(previousItems) {
  const prevMap = buildPrevMap(Array.isArray(previousItems) ? previousItems : null);

  const [cnIndex, usIndustry] = await Promise.all([
    fetchCnIndex(prevMap).catch(() =>
      CN_INDEX_META.map((m) => {
        const prev = prevMap.get(m.code);
        return prev ? { ...prev, ...m } : { ...m, error: 'no-data' };
      })
    ),
    fetchUsIndustries(prevMap).catch(() =>
      US_INDUSTRY_META.map((m) => {
        const prev = prevMap.get(m.code);
        return prev ? { ...prev, ...m } : { ...m, error: 'no-data' };
      })
    ),
  ]);

  const byCode = new Map([...cnIndex, ...usIndustry].map((item) => [item.code, item]));
  return INDUSTRY_META.map((meta) => byCode.get(meta.code) || { ...meta, error: 'no-data' });
}

module.exports = {
  fetchIndustries,
  fetchCnIndustries,
  getCompleteCnTradeDate,
  INDUSTRY_META,
  CN_INDEX_META,
  US_INDUSTRY_META,
  SECTOR_GROUPS,
};
