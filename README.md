# EconRadar

国内外主要指数与宏观经济指标雷达。

## 网页版

**https://wentao-hu.github.io/econradar/**

- 桌面端：顶部导航 + 自适应卡片网格
- 移动端：底部 Tab 栏 + 双列卡片，适配安全区
- 数据更新：**按需抓取，无人打开页面时不更新任何数据**；电脑端/手机端打开且停留可见时，由 Cloudflare Pages Functions（`sync/functions/api/data.js` + KV）按需抓取并缓存 10 分钟，前端每 10 分钟自动拉取一次（切后台/关闭即停），点击「刷新」可强制即时更新

静态页面托管在 GitHub Pages，行情与资金流向接口通过 Cloudflare Pages Functions
（`https://econradar-sync.pages.dev/api/data`）在服务端代理抓取并带 CORS 返回，
同源 `web/data/latest.json` 仅作主接口异常时的兜底快照。

### 本地预览

```bash
node scripts/collect.js          # 抓取兜底快照，输出 web/data/latest.json
cd web && python3 -m http.server 8899
```

打开 http://127.0.0.1:8899/ 。

### 数据采集

`sync/functions/api/data.js` 与 `scripts/collect.js` 共用 `lib/` 下的数据源（与 Electron 版同一套解析逻辑），
任一数据源抓取失败时沿用上次快照。

### 部署

1. **静态网页**（`.github/workflows/deploy-pages.yml`）：仅在代码 `push` 到 `main`（或手动 `workflow_dispatch`）时产出兜底快照并部署 `web/` 到 GitHub Pages，不再 7×24 定时空跑；
2. **按需数据 API & 排序同步**（`sync/`）：

```bash
cd sync
npx wrangler pages deploy public --project-name econradar-sync --branch main
```

API：
- `GET https://econradar-sync.pages.dev/api/data`（10 分钟内跨设备共享缓存，`?force=1` 强制刷新）
- `GET/PUT https://econradar-sync.pages.dev/api/order`（跨设备排序同步；拖拽结束后约 0.8 秒上传，页面可见时每 30 秒拉取一次）

## Electron 版（保留）

```bash
npm install
npm start        # 运行（Mac / Windows 均可，无原生模块）
```

打包：

```bash
npm run dist       # Mac（dmg + zip，输出到 dist/）
npm run dist:win   # Windows（NSIS 安装包 + zip，x64 + arm64；Mac 上交叉打包亦可）
```
