'use strict';

/* EconRadar 中美国债收益率原数据页
   直连东财数据中心 RPTA_WEB_TREASURYYIELD（CORS 原生放行，手机与电脑零跳转秒开）。 */

const API_URL =
  'https://datacenter-web.eastmoney.com/api/data/v1/get' +
  '?reportName=RPTA_WEB_TREASURYYIELD' +
  '&columns=SOLAR_DATE,EMM00588704,EMM00166462,EMM00166466,EMM00166469,EMG00001306,EMG00001308,EMG00001310,EMG00001312' +
  '&pageNumber=1&pageSize=260&sortColumns=SOLAR_DATE&sortTypes=-1&source=WEB&client=WEB';

const BONDS = {
  cn10: { name: '中国 10 年期国债收益率', field: 'EMM00166466', digits: 4, group: 'cn', source: '中国债券信息网' },
  cn30: { name: '中国 30 年期国债收益率', field: 'EMM00166469', digits: 4, group: 'cn', source: '中国债券信息网' },
  us2:  { name: '美国 2 年期国债收益率',  field: 'EMG00001306', digits: 2, group: 'us', source: '美联储官方数据' },
  us10: { name: '美国 10 年期国债收益率', field: 'EMG00001310', digits: 2, group: 'us', source: '美联储官方数据' },
  us30: { name: '美国 30 年期国债收益率', field: 'EMG00001312', digits: 2, group: 'us', source: '美联储官方数据' },
};

const GROUP_COLS = {
  cn: [
    { key: 'cn2',  label: '2年期',  field: 'EMM00588704', digits: 4 },
    { key: 'cn5',  label: '5年期',  field: 'EMM00166462', digits: 4 },
    { key: 'cn10', label: '10年期', field: 'EMM00166466', digits: 4 },
    { key: 'cn30', label: '30年期', field: 'EMM00166469', digits: 4 },
  ],
  us: [
    { key: 'us2',  label: '2年期',  field: 'EMG00001306', digits: 2 },
    { key: 'us5',  label: '5年期',  field: 'EMG00001308', digits: 2 },
    { key: 'us10', label: '10年期', field: 'EMG00001310', digits: 2 },
    { key: 'us30', label: '30年期', field: 'EMG00001312', digits: 2 },
  ],
};

const params = new URLSearchParams(location.search);
let activeBond = BONDS[params.get('bond')] ? params.get('bond') : 'cn10';
let activeGroup = BONDS[activeBond].group;
let rangeDays = 65;
let rawRows = [];
let activeSeries = [];

function goBack() {
  if (history.length > 1 && document.referrer && document.referrer.startsWith(location.origin)) {
    history.back();
  } else {
    location.href = './#overview';
  }
}

document.getElementById('back-btn').addEventListener('click', goBack);

// 手机页内右滑返回主页（避开最左 24px 给系统原生边缘返回）
let swipeStart = null;
document.addEventListener('touchstart', (e) => {
  if (e.touches.length !== 1 || e.target.closest('#chart-box')) return;
  const t = e.touches[0];
  if (t.clientX < 24 || t.clientX > window.innerWidth * 0.72) return;
  swipeStart = { x: t.clientX, y: t.clientY, time: Date.now() };
}, { passive: true });
document.addEventListener('touchmove', (e) => {
  if (!swipeStart || e.touches.length !== 1) return;
  const t = e.touches[0];
  if (Math.abs(t.clientY - swipeStart.y) > 44 || t.clientX - swipeStart.x < -12) swipeStart = null;
}, { passive: true });
document.addEventListener('touchend', (e) => {
  if (!swipeStart) return;
  const t = e.changedTouches[0];
  const dx = t.clientX - swipeStart.x;
  const dy = Math.abs(t.clientY - swipeStart.y);
  const dt = Date.now() - swipeStart.time;
  swipeStart = null;
  if (dx >= 72 && dy <= 42 && dx > dy * 1.8 && dt <= 500) goBack();
}, { passive: true });

function calcBp(cur, prev, digits) {
  if (cur == null || prev == null) return null;
  const diff = Number((cur - prev).toFixed(digits));
  const bp = Number((diff * 100).toFixed(Math.max(0, digits - 2)));
  return Math.abs(bp) < 0.005 ? 0 : bp;
}

function fmtBp(bp) {
  if (bp == null || !Number.isFinite(bp)) return '--';
  if (Math.abs(bp) < 0.005) return '0bp';
  return `${bp > 0 ? '+' : '-'}${Math.abs(bp).toFixed(2).replace(/\.?0+$/, '')}bp`;
}

function dirOf(v) {
  if (v == null || Math.abs(v) < 0.005) return 'flat';
  return v > 0 ? 'up' : 'down';
}

function getBondSeries(bondKey) {
  const spec = BONDS[bondKey];
  // rawRows 为日期倒序，过滤该品种有效交易日后转为升序
  const valid = [];
  for (const r of rawRows) {
    const val = r && r[spec.field] != null ? Number(r[spec.field]) : NaN;
    if (!Number.isFinite(val)) continue;
    valid.push({ date: String(r.SOLAR_DATE || '').slice(0, 10), value: Number(val.toFixed(spec.digits)) });
  }
  valid.reverse();
  for (let i = 0; i < valid.length; i += 1) {
    valid[i].bp = i > 0 ? calcBp(valid[i].value, valid[i - 1].value, spec.digits) : null;
  }
  return valid;
}

function renderHeroAndChart() {
  const spec = BONDS[activeBond];
  const full = getBondSeries(activeBond);
  const series = full.slice(-rangeDays);
  activeSeries = series;

  document.querySelectorAll('.bond-tab').forEach((btn) => {
    const on = btn.dataset.bond === activeBond;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', String(on));
  });

  const nameEl = document.getElementById('hero-name');
  const valEl = document.getElementById('hero-val');
  const bpEl = document.getElementById('hero-bp');
  const metaEl = document.getElementById('hero-meta');
  const tipEl = document.getElementById('chart-tip');
  const svg = document.getElementById('chart-svg');

  nameEl.textContent = `${spec.name} · ${spec.source}`;
  if (!series.length) {
    valEl.textContent = '--';
    bpEl.textContent = '--';
    bpEl.className = 'bp-pill flat';
    metaEl.textContent = '';
    svg.innerHTML = '';
    return;
  }

  const latest = series[series.length - 1];
  const vals = series.map((p) => p.value);
  const minV = Math.min(...vals);
  const maxV = Math.max(...vals);
  const dir = dirOf(latest.bp);

  valEl.textContent = `${latest.value.toFixed(spec.digits)}%`;
  bpEl.textContent = fmtBp(latest.bp);
  bpEl.className = `bp-pill ${dir}`;
  metaEl.textContent = `${latest.date} 收盘 · 区间 ${minV.toFixed(spec.digits)}% ~ ${maxV.toFixed(spec.digits)}%`;
  tipEl.innerHTML = `<span>按住或滑动图表查看每日数值</span><span>${series[0].date} ~ ${latest.date}</span>`;

  drawSvgChart(svg, series, spec.digits, minV, maxV);
}

function drawSvgChart(svg, series, digits, minV, maxV) {
  // 按真实 CSS 像素 1:1 设置 viewBox，杜绝 preserveAspectRatio="none" 导致的文字拉伸压扁与发虚
  const rect = svg.getBoundingClientRect();
  const W = Math.max(280, Math.round(rect.width || svg.clientWidth || 640));
  const H = Math.max(160, Math.round(rect.height || svg.clientHeight || 220));
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);

  const compact = W < 440;
  const fontSize = compact ? 10 : 11;
  const padL = digits === 4 ? (compact ? 48 : 54) : (compact ? 40 : 46);
  const padR = 10;
  const padT = 12;
  const padB = 24;
  const cw = W - padL - padR;
  const ch = H - padT - padB;
  const span = Math.max(maxV - minV, 0.04);
  const lo = minV - span * 0.12;
  const hi = maxV + span * 0.12;

  const xOf = (i) => padL + (series.length <= 1 ? cw / 2 : (i / (series.length - 1)) * cw);
  const yOf = (v) => padT + ((hi - v) / (hi - lo)) * ch;

  const pts = series.map((p, i) => [xOf(i), yOf(p.value)]);
  const lineD = pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const areaD = `${lineD} L${pts[pts.length - 1][0].toFixed(1)},${(padT + ch).toFixed(1)} L${pts[0][0].toFixed(1)},${(padT + ch).toFixed(1)} Z`;

  const fontFamily = '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif';
  let grid = '';
  for (let i = 0; i <= 3; i += 1) {
    const v = hi - ((hi - lo) * i) / 3;
    const y = yOf(v);
    grid += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="rgba(15,23,42,0.07)" stroke-width="1"/>`;
    grid += `<text x="${padL - 7}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="#64748b" font-size="${fontSize}" font-family='${fontFamily}'>${v.toFixed(digits === 4 ? 3 : 2)}%</text>`;
  }

  const midIdx = Math.floor(series.length / 2);
  const fmtXDate = (d) => (compact ? d.slice(5) : d);
  const xLabels = [
    [padL, fmtXDate(series[0].date), 'start'],
    [xOf(midIdx), fmtXDate(series[midIdx].date), 'middle'],
    [W - padR, fmtXDate(series[series.length - 1].date), 'end'],
  ]
    .map(([x, txt, anchor]) => `<text x="${x.toFixed(1)}" y="${H - 6}" text-anchor="${anchor}" fill="#64748b" font-size="${fontSize}" font-family='${fontFamily}'>${txt}</text>`)
    .join('');

  const lastPt = pts[pts.length - 1];
  svg.innerHTML =
    `<defs><linearGradient id="gArea" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#2563eb" stop-opacity="0.16"/><stop offset="100%" stop-color="#2563eb" stop-opacity="0.01"/></linearGradient></defs>` +
    grid +
    xLabels +
    `<path d="${areaD}" fill="url(#gArea)"/>` +
    `<path d="${lineD}" fill="none" stroke="#2563eb" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>` +
    `<line id="cross-x" x1="0" y1="${padT}" x2="0" y2="${padT + ch}" stroke="rgba(37,99,235,0.45)" stroke-width="1" stroke-dasharray="3 3" visibility="hidden"/>` +
    `<circle id="cross-dot" cx="${lastPt[0].toFixed(1)}" cy="${lastPt[1].toFixed(1)}" r="4" fill="#2563eb" stroke="#fff" stroke-width="1.8"/>`;

  svg._meta = { W, padL, cw, pts, digits };
}

function inspectPoint(clientX) {
  const svg = document.getElementById('chart-svg');
  if (!svg._meta || !activeSeries.length) return;
  const rect = svg.getBoundingClientRect();
  if (!rect.width) return;
  const { W, padL, cw, pts, digits } = svg._meta;
  const relX = ((clientX - rect.left) / rect.width) * W;
  const ratio = Math.max(0, Math.min(1, (relX - padL) / cw));
  const idx = Math.round(ratio * (activeSeries.length - 1));
  const item = activeSeries[idx];
  const pt = pts[idx];
  const line = document.getElementById('cross-x');
  const dot = document.getElementById('cross-dot');
  if (line && dot) {
    line.setAttribute('x1', pt[0].toFixed(1));
    line.setAttribute('x2', pt[0].toFixed(1));
    line.setAttribute('visibility', 'visible');
    dot.setAttribute('cx', pt[0].toFixed(1));
    dot.setAttribute('cy', pt[1].toFixed(1));
  }
  const dir = dirOf(item.bp);
  document.getElementById('chart-tip').innerHTML =
    `<span><span class="tip-date">${item.date}</span> · 收盘 <span class="tip-val">${item.value.toFixed(digits)}%</span></span>` +
    `<span class="bp-pill ${dir}">${fmtBp(item.bp)}</span>`;
}

let resizeTimer = null;
function scheduleChartRedraw() {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (rawRows.length) renderHeroAndChart();
  }, 60);
}
window.addEventListener('resize', scheduleChartRedraw);
if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(scheduleChartRedraw).observe(chartSvg);
}

const chartSvg = document.getElementById('chart-svg');
chartSvg.addEventListener('pointerdown', (e) => inspectPoint(e.clientX));
chartSvg.addEventListener('pointermove', (e) => {
  if (e.pointerType === 'mouse' || e.buttons > 0) inspectPoint(e.clientX);
});

function renderTable() {
  document.querySelectorAll('.group-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.group === activeGroup);
  });
  const cols = GROUP_COLS[activeGroup];
  const head = document.getElementById('tbl-head');
  const body = document.getElementById('tbl-body');

  head.innerHTML =
    '<tr><th>日期</th>' +
    cols.map((c) => `<th class="${c.key === activeBond ? 'hl' : ''}">${c.label}</th>`).join('') +
    '</tr>';

  // 只展示该组至少有一列非空的交易日（最多显示近 120 个交易日）
  const filtered = rawRows.filter((r) => cols.some((c) => r[c.field] != null && Number.isFinite(Number(r[c.field]))));
  if (!filtered.length) {
    body.innerHTML = '<tr><td colspan="5" class="empty">暂无原始数据</td></tr>';
    return;
  }

  // 预计算高亮列的每日 BP（基于有效交易日相邻行）
  const hlCol = cols.find((c) => c.key === activeBond);
  const bpByDate = new Map();
  if (hlCol) {
    const validForHl = filtered.filter((r) => r[hlCol.field] != null && Number.isFinite(Number(r[hlCol.field])));
    for (let i = 0; i < validForHl.length - 1; i += 1) {
      const d = String(validForHl[i].SOLAR_DATE || '').slice(0, 10);
      bpByDate.set(d, calcBp(Number(validForHl[i][hlCol.field]), Number(validForHl[i + 1][hlCol.field]), hlCol.digits));
    }
  }

  const frag = document.createDocumentFragment();
  for (const r of filtered.slice(0, 120)) {
    const date = String(r.SOLAR_DATE || '').slice(0, 10);
    const tr = document.createElement('tr');
    const tdDate = document.createElement('td');
    tdDate.textContent = date;
    tr.appendChild(tdDate);

    for (const c of cols) {
      const td = document.createElement('td');
      const isHl = c.key === activeBond;
      if (isHl) td.className = 'hl';
      const val = r[c.field] != null && Number.isFinite(Number(r[c.field])) ? Number(r[c.field]) : null;
      if (val == null) {
        td.textContent = '--';
      } else {
        const valSpan = document.createElement('span');
        valSpan.className = 'cell-val';
        valSpan.textContent = `${val.toFixed(c.digits)}%`;
        td.appendChild(valSpan);
        if (isHl && bpByDate.has(date)) {
          const bp = bpByDate.get(date);
          const span = document.createElement('span');
          span.className = `bp-sub ${dirOf(bp)}`;
          span.textContent = fmtBp(bp);
          td.appendChild(span);
        }
      }
      tr.appendChild(td);
    }
    frag.appendChild(tr);
  }
  body.innerHTML = '';
  body.appendChild(frag);
}

document.querySelectorAll('.bond-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    activeBond = btn.dataset.bond;
    activeGroup = BONDS[activeBond].group;
    history.replaceState(null, '', `?bond=${activeBond}`);
    renderHeroAndChart();
    renderTable();
  });
});

document.querySelectorAll('.range-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    rangeDays = Number(btn.dataset.days) || 65;
    document.querySelectorAll('.range-btn').forEach((b) => b.classList.toggle('active', b === btn));
    renderHeroAndChart();
  });
});

document.querySelectorAll('.group-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    activeGroup = btn.dataset.group;
    renderTable();
  });
});

async function init() {
  try {
    const res = await fetch(API_URL, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    rawRows = (json && json.result && Array.isArray(json.result.data)) ? json.result.data : [];
    renderHeroAndChart();
    renderTable();
  } catch (err) {
    document.getElementById('hero-name').textContent = '原数据加载失败';
    document.getElementById('tbl-body').innerHTML =
      `<tr><td colspan="5" class="empty">加载失败：${String(err.message || err)}，请刷新重试</td></tr>`;
  }
}

init();
