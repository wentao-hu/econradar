'use strict';

/**
 * 板块资金流向数据源：东方财富「数据中心 - 板块资金流向 - 行业板块」页
 *   https://data.eastmoney.com/bkzj/hy.html
 *
 * 页面图表（/newstatic/js/bkzj/list.js -> getbkdata）直接调用东财服务端代理接口：
 *   https://data.eastmoney.com/dataapi/bkzj/getbkzj?key={field}&code=m:90+s:4
 * 相比原 push2delay.eastmoney.com/api/qt/clist/get（2026-12 起频繁返回 502 或直接掐断非浏览器连接）：
 *   1) 与东财官网页面 100% 同源，一次请求即可返回全部 128 个行业板块，净流入/净流出无需发两次请求；
 *   2) 走 data.eastmoney.com 普通 HTTPS，实测本地与 Cloudflare 边缘均可稳定直连。
 *
 * 字段口径（与页面「今日/5日/10日排行」完全一致）：
 *   today -> f62（今日主力净流入，元）
 *   5d    -> f164（5 日主力净流入，元）
 *   10d   -> f174（10 日主力净流入，元）
 */

const API_BASE = 'https://data.eastmoney.com/dataapi/bkzj/getbkzj';
const BOARD_CODE = 'm:90+s:4';

/** 排行周期 -> 接口字段：today 今日 / 5d 五日 / 10d 十日 */
const RANGE_FIELDS = { today: 'f62', '5d': 'f164', '10d': 'f174' };

/** 页面地址：渲染层标题点击跳转，供用户手动核对数据 */
const PAGE_URL = 'https://data.eastmoney.com/bkzj/hy.html';

/** 单次请求超时 */
const FETCH_TIMEOUT_MS = 10000;

/** 净流入/净流出各取前 10 个板块 */
const TOP_N = 10;

/** 拉取全部行业板块指定周期的主力净流入列表 */
async function fetchAllBoards(field) {
  const url = `${API_BASE}?key=${encodeURIComponent(field)}&code=${BOARD_CODE}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url, {
      signal: controller.signal,
      headers: {
        Referer: PAGE_URL,
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
    });
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('板块资金流向接口请求超时，请稍后重试');
    throw err;
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new Error(`板块资金流向接口响应异常: HTTP ${res.status}`);
  const json = await res.json();
  const diff = json && json.data && Array.isArray(json.data.diff) ? json.data.diff : [];
  return diff
    .filter((d) => typeof d[field] === 'number' && Number.isFinite(d[field])) // 非交易日字段为 "-"，直接剔除
    .map((d) => ({ code: d.f12, name: d.f14, amount: d[field] }));
}

/**
 * 拉取行业板块主力净流入/净流出 TOP10 及各自合计（合计为上榜 10 个板块之和）
 * @param {string} [range='today'] 排行周期：'today' 今日 / '5d' 五日 / '10d' 十日
 */
async function fetchFundFlow(range = 'today') {
  const field = RANGE_FIELDS[range] || RANGE_FIELDS.today;
  const boards = await fetchAllBoards(field);
  if (!boards.length) throw new Error('板块资金流向接口返回为空');

  // 降序取前 10 个真实净流入板块，升序取前 10 个真实净流出板块
  const inflow = boards
    .filter((b) => b.amount > 0)
    .sort((a, b) => b.amount - a.amount)
    .slice(0, TOP_N);
  const outflow = boards
    .filter((b) => b.amount < 0)
    .sort((a, b) => a.amount - b.amount)
    .slice(0, TOP_N);
  const sum = (list) => list.reduce((acc, b) => acc + b.amount, 0);
  return {
    pageUrl: PAGE_URL,
    inflow,
    outflow,
    inflowTotal: sum(inflow),
    outflowTotal: sum(outflow),
  };
}

module.exports = { fetchFundFlow, PAGE_URL, RANGE_FIELDS };
