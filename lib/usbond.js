'use strict';

/**
 * 中美国债收益率统一数据源：东方财富数据中心「中美国债收益率」官方曲线
 *   接口：datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPTA_WEB_TREASURYYIELD
 *   核对页：https://data.eastmoney.com/cjsj/zmgzsyl.html
 *
 * 数据源头：
 *   - 中国 10Y / 30Y：中国债券信息网（中央国债登记结算公司官方每日收盘收益率曲线，4 位小数）
 *   - 美国 2Y / 10Y / 30Y：美联储官方每日国债收益率（2 位小数）
 *
 * 优势：
 *   1) 单次 HTTP 请求即可取回全部 5 只中美国债最新及历史交易日收盘收益率，无假昨收、无做市商点差；
 *   2) 走 datacenter-web.eastmoney.com，本地与 Cloudflare 边缘均稳定直连，无 push2delay 断连/超时问题；
 *   3) 债券变动口径统一以基点（BP，1bp = 0.01 个百分点）衡量，不输出相对涨跌幅百分比。
 */

const CURVE_API_URL =
  'https://datacenter-web.eastmoney.com/api/data/v1/get' +
  '?reportName=RPTA_WEB_TREASURYYIELD' +
  '&columns=SOLAR_DATE,EMM00166466,EMM00166469,EMG00001306,EMG00001310,EMG00001312' +
  '&pageNumber=1&pageSize=15&sortColumns=SOLAR_DATE&sortTypes=-1&source=WEB&client=WEB';

const PAGE_URL = 'https://data.eastmoney.com/cjsj/zmgzsyl.html';

/** 单次请求超时 */
const FETCH_TIMEOUT_MS = 8000;

/**
 * 中美国债 5 个期限元数据。
 * 保持 globalbd_* 稳定 code，兼容用户已保存的卡片排序与置顶。
 */
const USBOND_META = [
  {
    code: 'globalbd_cn10yt',
    group: 'bond',
    name: '中国10年期国债收益率',
    unit: '%',
    digits: 4,
    field: 'EMM00166466',
    url: PAGE_URL,
  },
  {
    code: 'globalbd_cn30yt',
    group: 'bond',
    name: '中国30年期国债收益率',
    unit: '%',
    digits: 4,
    field: 'EMM00166469',
    url: PAGE_URL,
  },
  {
    code: 'globalbd_us2yt',
    group: 'bond',
    name: '美债2年收益率',
    unit: '%',
    digits: 2,
    field: 'EMG00001306',
    url: PAGE_URL,
  },
  {
    code: 'globalbd_us10yt',
    group: 'bond',
    name: '美债10年收益率',
    unit: '%',
    digits: 2,
    field: 'EMG00001310',
    url: PAGE_URL,
  },
  {
    code: 'globalbd_us30yt',
    group: 'bond',
    name: '美债30年收益率',
    unit: '%',
    digits: 2,
    field: 'EMG00001312',
    url: PAGE_URL,
  },
];

function toFixedNumber(v, digits) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  const rounded = Number(n.toFixed(digits));
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** 从官方收益率曲线记录数组中解析单个期限的最新收盘值与 BP 变动 */
function parseBondSeries(rows, meta) {
  // 中美节假日不同步：某日一方休市时对应字段为 null，按单只独立筛选最近两个有效交易日
  const valid = (Array.isArray(rows) ? rows : []).filter(
    (r) => r && r[meta.field] != null && Number.isFinite(Number(r[meta.field]))
  );
  const latest = valid[0];
  const prev = valid[1];
  if (!latest) return { ...meta, error: 'no-data' };

  const price = toFixedNumber(latest[meta.field], meta.digits);
  const prevVal = prev ? toFixedNumber(prev[meta.field], meta.digits) : null;
  if (price == null) return { ...meta, error: 'parse-failed' };

  // 先在精确小数位上做差再换算成 BP，避免 IEEE-754 浮点误差（如 4.98 - 4.99 = -0.009999999999999787）
  const change = prevVal != null ? toFixedNumber(price - prevVal, meta.digits) : null;
  const bpDigits = Math.max(0, meta.digits - 2);
  const changeBp = change != null ? toFixedNumber(change * 100, bpDigits) : null;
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

/** 单次请求拉取全部 5 只中美国债官方收盘收益率 */
async function fetchUsBond() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(CURVE_API_URL, {
      signal: controller.signal,
      headers: {
        Referer: PAGE_URL,
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
      },
    });
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('国债收益率曲线接口请求超时');
    throw err;
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new Error(`国债收益率曲线接口响应异常: HTTP ${res.status}`);
  const json = await res.json();
  const rows = json && json.result && Array.isArray(json.result.data) ? json.result.data : [];
  if (!rows.length) throw new Error('国债收益率曲线接口返回为空');
  return USBOND_META.map((meta) => parseBondSeries(rows, meta));
}

module.exports = { fetchUsBond, USBOND_META, parseBondSeries, PAGE_URL };
