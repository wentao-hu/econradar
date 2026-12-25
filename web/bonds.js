'use strict';

/* EconRadar 中美国债收益率原数据页
   直连东财数据中心 RPTA_WEB_TREASURYYIELD（CORS 原生放行），支持最多 5 项多选多色对比与当日 BP 气泡。 */

const API_URL =
  'https://datacenter-web.eastmoney.com/api/data/v1/get' +
  '?reportName=RPTA_WEB_TREASURYYIELD' +
  '&columns=SOLAR_DATE,EMM00588704,EMM00166462,EMM00166466,EMM00166469,EMG00001306,EMG00001308,EMG00001310,EMG00001312' +
  '&pageNumber=1&pageSize=260&sortColumns=SOLAR_DATE&sortTypes=-1&source=WEB&client=WEB';

/** 经 dataviz validate_palette 全绿 PASS 的 5 色分类调色板：颜色固定绑定品种，增删项绝不漂移 */
const BOND_KEYS = ['cn10', 'cn30', 'us2', 'us10', 'us30'];
const BONDS = {
  cn10: { name: '中国 10 年期国债收益率', short: '中债 10Y', field: 'EMM00166466', digits: 4, group: 'cn', source: '中国债券信息网', color: '#2563eb' },
  cn30: { name: '中国 30 年期国债收益率', short: '中债 30Y', field: 'EMM00166469', digits: 4, group: 'cn', source: '中国债券信息网', color: '#e05a2b' },
  us2:  { name: '美国 2 年期国债收益率',  short: '美债 2Y',  field: 'EMG00001306', digits: 2, group: 'us', source: '美联储官方数据', color: '#0f9d7a' },
  us10: { name: '美国 10 年期国债收益率', short: '美债 10Y', field: 'EMG00001310', digits: 2, group: 'us', source: '美联储官方数据', color: '#b8860b' },
  us30: { name: '美国 30 年期国债收益率', short: '美债 30Y', field: 'EMG00001312', digits: 2, group: 'us', source: '美联储官方数据', color: '#b83280' },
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
const hasBondParam = params.has('bond');
const parsedParam = (params.get('bond') || '').split(',').filter((k) => BONDS[k]);
let selectedBonds = hasBondParam ? [...new Set(parsedParam)] : ['cn10'];
let activeGroup = selectedBonds.length ? BONDS[selectedBonds[0]].group : 'cn';
let rangeDays = 65;
let rawRows = [];
let chartModel = null;

const chartSvg = document.getElementById('chart-svg');
const popoverEl = document.getElementById('chart-popover');

function goBack() {
  if (history.length > 1 && document.referrer && document.referrer.startsWith(location.origin)) {
    history.back();
  } else {
    location.href = './#overview';
  }
}

document.getElementById('back-btn').addEventListener('click', goBack);

// 手机页内右滑返回主页（避开最左 24px 与图表拖动区）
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

function orderedSelected() {
  return BOND_KEYS.filter((k) => selectedBonds.includes(k));
}

/** 针对单只债券构建按日期升序的有效交易日字典：date -> { date, value, bp } */
function buildBondMap(bondKey) {
  const spec = BONDS[bondKey];
  const valid = [];
  for (const r of rawRows) {
    const val = r && r[spec.field] != null ? Number(r[spec.field]) : NaN;
    if (!Number.isFinite(val)) continue;
    valid.push({ date: String(r.SOLAR_DATE || '').slice(0, 10), value: Number(val.toFixed(spec.digits)) });
  }
  valid.reverse();
  const map = new Map();
  for (let i = 0; i < valid.length; i += 1) {
    valid[i].bp = i > 0 ? calcBp(valid[i].value, valid[i - 1].value, spec.digits) : null;
    map.set(valid[i].date, valid[i]);
  }
  return { list: valid, map };
}

function syncPickerUI() {
  const keys = orderedSelected();
  document.querySelectorAll('.bond-tab').forEach((btn) => {
    const on = keys.includes(btn.dataset.bond);
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
  });
  const allBtn = document.getElementById('select-all-btn');
  if (allBtn) {
    allBtn.textContent = keys.length === BOND_KEYS.length ? '清空选择' : '全选 5 项对比';
  }
}

function drawEmptySvgChart() {
  const rect = chartSvg.getBoundingClientRect();
  const W = Math.max(280, Math.round(rect.width || chartSvg.clientWidth || 640));
  const H = Math.max(180, Math.round(rect.height || chartSvg.clientHeight || 240));
  chartSvg.setAttribute('viewBox', `0 0 ${W} ${H}`);

  const padL = 20;
  const padR = 20;
  const padT = 20;
  const padB = 24;
  const ch = H - padT - padB;
  const fontFamily = "'Anthropic Sans', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', system-ui, sans-serif";
  let grid = '';
  for (let i = 0; i <= 4; i += 1) {
    const y = padT + (ch * i) / 4;
    grid += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="rgba(13,13,13,0.06)" stroke-width="1"/>`;
  }
  chartSvg.innerHTML =
    grid +
    `<text x="${(W / 2).toFixed(1)}" y="${(H / 2 + 4).toFixed(1)}" text-anchor="middle" fill="#858580" font-size="${W < 440 ? 12 : 13}" font-family="${fontFamily}">点击上方按钮选择国债收益率曲线</text>`;
  chartModel = null;
}

function renderHeroAndChart() {
  syncPickerUI();
  const keys = orderedSelected();
  const singleEl = document.getElementById('hero-single');
  const multiEl = document.getElementById('hero-multi');
  const chipsEl = document.getElementById('multi-chips');
  const emptyEl = document.getElementById('hero-empty');
  const spanEl = document.getElementById('chart-span');

  popoverEl.hidden = true;
  popoverEl.innerHTML = '';

  if (keys.length === 0) {
    singleEl.hidden = true;
    multiEl.hidden = true;
    chipsEl.hidden = true;
    chipsEl.innerHTML = '';
    emptyEl.hidden = false;
    spanEl.textContent = '';
    drawEmptySvgChart();
    return;
  }
  emptyEl.hidden = true;

  const maps = {};
  for (const k of keys) maps[k] = buildBondMap(k);

  // 汇总所有已选品种的联合升序日期轴（取近 rangeDays 个有效日）
  const dateSet = new Set();
  for (const k of keys) {
    for (const p of maps[k].list) dateSet.add(p.date);
  }
  const allDates = Array.from(dateSet).sort();
  const dates = allDates.slice(-rangeDays);

  if (keys.length === 1) {
    singleEl.hidden = false;
    multiEl.hidden = true;
    chipsEl.hidden = true;
    chipsEl.innerHTML = '';
    const k = keys[0];
    const spec = BONDS[k];
    const list = maps[k].list.filter((p) => dates.includes(p.date));
    document.getElementById('hero-name').textContent = `${spec.name} · ${spec.source}`;
    if (list.length) {
      const latest = list[list.length - 1];
      const vals = list.map((p) => p.value);
      document.getElementById('hero-val').textContent = `${latest.value.toFixed(spec.digits)}%`;
      const bpEl = document.getElementById('hero-bp');
      bpEl.textContent = fmtBp(latest.bp);
      bpEl.className = `bp-pill ${dirOf(latest.bp)}`;
      document.getElementById('hero-meta').textContent =
        `${latest.date} 收盘 · 区间 ${Math.min(...vals).toFixed(spec.digits)}% ~ ${Math.max(...vals).toFixed(spec.digits)}%`;
    }
  } else {
    singleEl.hidden = true;
    multiEl.hidden = false;
    chipsEl.hidden = false;
    chipsEl.dataset.count = String(keys.length);
    const titleEl = document.getElementById('hero-multi-title');
    titleEl.innerHTML = `已选 ${keys.length} 项国债走势对比<span class="hero-multi-sub">点击上方按钮可增减或清空</span>`;
    chipsEl.innerHTML = '';
    for (const k of keys) {
      const spec = BONDS[k];
      const latest = maps[k].list[maps[k].list.length - 1];
      const chip = document.createElement('div');
      chip.className = 'multi-chip';

      const row1 = document.createElement('div');
      row1.className = 'mc-row1';
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.style.background = spec.color;
      const name = document.createElement('span');
      name.className = 'mc-name';
      name.textContent = spec.short;
      row1.append(dot, name);

      const row2 = document.createElement('div');
      row2.className = 'mc-row2';
      const val = document.createElement('span');
      val.className = 'mc-val';
      val.textContent = latest ? `${latest.value.toFixed(spec.digits)}%` : '--';
      const bp = document.createElement('span');
      bp.className = `mc-bp ${latest ? dirOf(latest.bp) : 'flat'}`;
      bp.textContent = latest ? fmtBp(latest.bp) : '--';
      row2.append(val, bp);

      chip.append(row1, row2);
      chipsEl.appendChild(chip);
    }
  }

  spanEl.textContent = dates.length ? `${dates[0]} ~ ${dates[dates.length - 1]}` : '';
  drawMultiSvgChart(keys, dates, maps);
}

function drawMultiSvgChart(keys, dates, maps) {
  if (!dates.length) {
    chartSvg.innerHTML = '';
    chartModel = null;
    return;
  }

  const rect = chartSvg.getBoundingClientRect();
  const W = Math.max(280, Math.round(rect.width || chartSvg.clientWidth || 640));
  const H = Math.max(180, Math.round(rect.height || chartSvg.clientHeight || 240));
  chartSvg.setAttribute('viewBox', `0 0 ${W} ${H}`);

  // 汇总所有已选品种在当前日期窗口内的全局最小/最大值
  let minV = Infinity;
  let maxV = -Infinity;
  for (const k of keys) {
    for (const d of dates) {
      const p = maps[k].map.get(d);
      if (p) {
        if (p.value < minV) minV = p.value;
        if (p.value > maxV) maxV = p.value;
      }
    }
  }
  if (!Number.isFinite(minV) || !Number.isFinite(maxV)) {
    chartSvg.innerHTML = '';
    chartModel = null;
    return;
  }

  const compact = W < 440;
  const fontSize = compact ? 10 : 11;
  const need3Digits = keys.every((k) => BONDS[k].digits === 4) && maxV - minV < 1.2;
  const padL = need3Digits ? (compact ? 48 : 54) : (compact ? 40 : 46);
  const padR = 12;
  const padT = 14;
  const padB = 24;
  const cw = W - padL - padR;
  const ch = H - padT - padB;
  const span = Math.max(maxV - minV, 0.04);
  const lo = minV - span * 0.1;
  const hi = maxV + span * 0.1;

  const xOf = (i) => padL + (dates.length <= 1 ? cw / 2 : (i / (dates.length - 1)) * cw);
  const yOf = (v) => padT + ((hi - v) / (hi - lo)) * ch;

  const fontFamily = "'Anthropic Sans', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', system-ui, sans-serif";
  let grid = '';
  for (let i = 0; i <= 4; i += 1) {
    const v = hi - ((hi - lo) * i) / 4;
    const y = yOf(v);
    grid += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="rgba(13,13,13,0.06)" stroke-width="1"/>`;
    grid += `<text x="${padL - 7}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="#555552" font-size="${fontSize}" font-family="${fontFamily}">${v.toFixed(need3Digits ? 3 : 2)}%</text>`;
  }

  const midIdx = Math.floor(dates.length / 2);
  const fmtXDate = (d) => (compact ? d.slice(5) : d);
  const xLabels = [
    [padL, fmtXDate(dates[0]), 'start'],
    [xOf(midIdx), fmtXDate(dates[midIdx]), 'middle'],
    [W - padR, fmtXDate(dates[dates.length - 1]), 'end'],
  ]
    .map(([x, txt, anchor]) => `<text x="${x.toFixed(1)}" y="${H - 6}" text-anchor="${anchor}" fill="#555552" font-size="${fontSize}" font-family="${fontFamily}">${txt}</text>`)
    .join('');

  let defs = '';
  let paths = '';
  let dots = '';

  for (const k of keys) {
    const spec = BONDS[k];
    const pts = [];
    for (let i = 0; i < dates.length; i += 1) {
      const p = maps[k].map.get(dates[i]);
      if (p) pts.push([xOf(i), yOf(p.value)]);
    }
    if (!pts.length) continue;
    const lineD = pts.map(([x, y], idx) => `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');

    // 仅单选时绘制淡面积渐变，多选时用干净纯多色折线避免色块互相污染
    if (keys.length === 1) {
      const areaD = `${lineD} L${pts[pts.length - 1][0].toFixed(1)},${(padT + ch).toFixed(1)} L${pts[0][0].toFixed(1)},${(padT + ch).toFixed(1)} Z`;
      defs = `<defs><linearGradient id="gArea" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${spec.color}" stop-opacity="0.16"/><stop offset="100%" stop-color="${spec.color}" stop-opacity="0.01"/></linearGradient></defs>`;
      paths += `<path d="${areaD}" fill="url(#gArea)"/>`;
    }
    paths += `<path d="${lineD}" fill="none" stroke="${spec.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;

    const last = pts[pts.length - 1];
    dots += `<circle id="dot-${k}" cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="4" fill="${spec.color}" stroke="#ffffff" stroke-width="2"/>`;
  }

  chartSvg.innerHTML =
    defs +
    grid +
    xLabels +
    paths +
    `<line id="cross-x" x1="0" y1="${padT}" x2="0" y2="${padT + ch}" stroke="rgba(13,13,13,0.28)" stroke-width="1" stroke-dasharray="3 3" visibility="hidden"/>` +
    dots;

  chartModel = { W, H, padL, padR, cw, keys, dates, maps, xOf, yOf };
}

function inspectAtClientX(clientX) {
  if (!chartModel || !chartModel.dates.length) return;
  const rect = chartSvg.getBoundingClientRect();
  if (!rect.width) return;

  const { W, padL, cw, keys, dates, maps, xOf, yOf } = chartModel;
  const relX = ((clientX - rect.left) / rect.width) * W;
  const ratio = Math.max(0, Math.min(1, (relX - padL) / cw));
  const idx = Math.round(ratio * (dates.length - 1));
  const date = dates[idx];
  const cx = xOf(idx);

  const cross = document.getElementById('cross-x');
  if (cross) {
    cross.setAttribute('x1', cx.toFixed(1));
    cross.setAttribute('x2', cx.toFixed(1));
    cross.setAttribute('visibility', 'visible');
  }

  // 构建气泡内容：每个债券严格两行（行1 颜色+名字；行2 收益率+正负 BP）
  popoverEl.innerHTML = '';
  popoverEl.classList.toggle('is-single', keys.length === 1);
  const head = document.createElement('div');
  head.className = 'pop-date';
  const dateSpan = document.createElement('span');
  dateSpan.textContent = date;
  const subSpan = document.createElement('small');
  subSpan.textContent = '当日收盘 · BP';
  head.append(dateSpan, subSpan);
  popoverEl.appendChild(head);

  const list = document.createElement('div');
  list.className = 'pop-rows';

  for (const k of keys) {
    const spec = BONDS[k];
    const point = maps[k].map.get(date);
    const dotEl = document.getElementById(`dot-${k}`);
    if (dotEl) {
      if (point) {
        dotEl.setAttribute('cx', cx.toFixed(1));
        dotEl.setAttribute('cy', yOf(point.value).toFixed(1));
        dotEl.setAttribute('visibility', 'visible');
      } else {
        dotEl.setAttribute('visibility', 'hidden');
      }
    }

    const row = document.createElement('div');
    row.className = 'pop-row';

    const line1 = document.createElement('div');
    line1.className = 'pop-line1';
    const d = document.createElement('span');
    d.className = 'pop-dot';
    d.style.background = spec.color;
    const nm = document.createElement('span');
    nm.className = 'pop-name';
    nm.textContent = spec.short;
    line1.append(d, nm);

    const line2 = document.createElement('div');
    line2.className = 'pop-line2';
    const val = document.createElement('span');
    val.className = 'pop-val';
    val.textContent = point ? `${point.value.toFixed(spec.digits)}%` : '休市';
    const bp = document.createElement('span');
    const dir = point ? dirOf(point.bp) : 'flat';
    bp.className = `pop-bp ${dir}`;
    bp.textContent = point ? fmtBp(point.bp) : '--';
    line2.append(val, bp);

    row.append(line1, line2);
    list.appendChild(row);
  }
  popoverEl.appendChild(list);
  popoverEl.hidden = false;

  // 桌面端智能左右避让浮动定位；手机端由 CSS position: static 固定在图表上方不遮挡手指
  if (window.innerWidth > 600) {
    const boxRect = document.getElementById('chart-box').getBoundingClientRect();
    const popW = popoverEl.offsetWidth || (keys.length === 1 ? 178 : 316);
    const anchorX = rect.left - boxRect.left + (cx / W) * rect.width;
    const placeRight = anchorX + 14 + popW <= boxRect.width - 4;
    const leftPx = placeRight ? anchorX + 14 : Math.max(4, anchorX - 14 - popW);
    popoverEl.style.top = '28px';
    popoverEl.style.transform = `translateX(${Math.round(leftPx)}px)`;
  }
}

chartSvg.addEventListener('pointerdown', (e) => inspectAtClientX(e.clientX));
chartSvg.addEventListener('pointermove', (e) => {
  if (e.pointerType === 'mouse' || e.buttons > 0) inspectAtClientX(e.clientX);
});
chartSvg.addEventListener('pointerleave', (e) => {
  if (e.pointerType !== 'mouse') return;
  const cross = document.getElementById('cross-x');
  if (cross) cross.setAttribute('visibility', 'hidden');
  popoverEl.hidden = true;
});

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

function renderTable() {
  document.querySelectorAll('.group-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.group === activeGroup);
  });
  const cols = GROUP_COLS[activeGroup];
  const head = document.getElementById('tbl-head');
  const body = document.getElementById('tbl-body');
  const hlSet = new Set(selectedBonds);

  head.innerHTML =
    '<tr><th>日期</th>' +
    cols.map((c) => `<th class="${hlSet.has(c.key) ? 'hl' : ''}">${c.label}</th>`).join('') +
    '</tr>';

  const filtered = rawRows.filter((r) => cols.some((c) => r[c.field] != null && Number.isFinite(Number(r[c.field]))));
  if (!filtered.length) {
    body.innerHTML = '<tr><td colspan="5" class="empty">暂无原始数据</td></tr>';
    return;
  }

  // 对当前组内所有已选高亮列分别预计算当日 BP
  const bpMaps = new Map();
  for (const col of cols) {
    if (!hlSet.has(col.key)) continue;
    const validForCol = filtered.filter((r) => r[col.field] != null && Number.isFinite(Number(r[col.field])));
    const m = new Map();
    for (let i = 0; i < validForCol.length - 1; i += 1) {
      const d = String(validForCol[i].SOLAR_DATE || '').slice(0, 10);
      m.set(d, calcBp(Number(validForCol[i][col.field]), Number(validForCol[i + 1][col.field]), col.digits));
    }
    bpMaps.set(col.key, m);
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
      const isHl = hlSet.has(c.key);
      if (isHl) td.className = 'hl';
      const val = r[c.field] != null && Number.isFinite(Number(r[c.field])) ? Number(r[c.field]) : null;
      if (val == null) {
        td.textContent = '--';
      } else {
        const valSpan = document.createElement('span');
        valSpan.className = 'cell-val';
        valSpan.textContent = `${val.toFixed(c.digits)}%`;
        td.appendChild(valSpan);
        const bpMap = bpMaps.get(c.key);
        if (isHl && bpMap && bpMap.has(date)) {
          const bp = bpMap.get(date);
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

function updateUrlQuery() {
  const joined = orderedSelected().join(',');
  history.replaceState(null, '', `?bond=${joined}`);
}

document.querySelectorAll('.bond-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.bond;
    if (selectedBonds.includes(key)) {
      // 允许取消到 0 个债券，此时折线图保持空白画布
      selectedBonds = selectedBonds.filter((k) => k !== key);
    } else {
      selectedBonds = [...selectedBonds, key];
      activeGroup = BONDS[key].group;
    }
    if (selectedBonds.length && !selectedBonds.some((k) => BONDS[k].group === activeGroup)) {
      activeGroup = BONDS[selectedBonds[0]].group;
    }
    updateUrlQuery();
    renderHeroAndChart();
    renderTable();
  });
});

document.getElementById('select-all-btn').addEventListener('click', () => {
  if (selectedBonds.length === BOND_KEYS.length) {
    selectedBonds = [];
  } else {
    selectedBonds = [...BOND_KEYS];
  }
  updateUrlQuery();
  renderHeroAndChart();
  renderTable();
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
