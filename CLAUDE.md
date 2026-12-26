# EconRadar 项目规则

## 1. 最高原则：金融数据准确性第一（提速不得牺牲准确度）

- **数据准确性是第一底线**：EconRadar 是金融行情与宏观监控工具，任何提速、分阶段加载、增量省略或缓存策略，都必须在**保证数据 100% 准确、口径一致**的前提下进行；当速度与准确度冲突时，无条件优先保证准确度。
- **单一权威源与同口径解析**：
  - 同一指标在网页前端、Cloudflare Functions、Electron 桌面端与 `scripts/collect.js` 中必须源自同一套经实测校验的权威接口（`lib/`）和完全一致的计算逻辑（价格精度、BP 换算、自然日回溯周/月涨跌幅等）；
  - 浏览器直连仅允许用于原生放行 CORS 且与 `lib/` 逐字段核对 100% 一致的官方接口（如东方财富数据中心 `datacenter-web.eastmoney.com` 中美国债与美国宏观），**严禁**为了提速混用口径不一致或数据滞后的替代源。
- **严禁假新鲜与静默降级**：
  - 单个模块刷新失败时保留该模块既有有效数据，并在界面诚实标注具体未更新模块，**绝不**将旧数据时间戳改写为当前时间，也**绝不**用更旧的静态快照覆盖已有较新数据；
  - 新数据覆盖旧数据前必须通过完整性校验（非空、有效数值、关键字段齐全）；
  - 仅在已验证数据处于收盘终态（如中证行业 38 项完整达到当日/周五收盘）或低频月度指标有效期内时，才允许基于交易日期比对跳过重复传输；盘中高频实时行情不得静默跳过拉取。
- **交易日与口径透明**：凡出现「今日」等相对时间表述，必须依据行情数据实际时间戳提取对应交易日（含日期与周几），避免周末、法定节假日及跨市场休市引发误判。

## 2. 执行顺序：手机网页端绝对优先，确认无误后再兼顾 Mac 网页端

- **手机网页端（iOS Safari / Android Chrome / 主屏 PWA）是首要保证的核心体验**，Mac 网页端与手机网页端共用同一个线上主网址 `https://wentao-hu.github.io/econradar/`。
- **固定开发与验收顺序**：每次改需求时，**先按手机网页端标准完成设计、适配、功能验证与线上部署**，确认手机网页端**简洁流畅、正常可用、美观清晰、无任何刷新失败或旧缓存问题**后，再兼顾 Mac 网页端排版与交互。
- 手机端核心体验底线：
  1. **稳定可用**：打开、切回前台、点击刷新均稳定成功，零 502 / 零卡死；
  2. **代码实时最新**：推送上线直接部署至 `https://wentao-hu.github.io/econradar/`，不滞留旧页面缓存，不让用户访问带临时查询参数的奇怪链接；
  3. **简洁美观清晰**：无冗余装饰文字、无截断/重叠、覆盖主流手机宽度（375px / 390px / 393px / 430px）与窄屏（≤360px）。

## 3. 前端发版防旧缓存硬规矩（四处版本号同步递增）

GitHub Pages 对静态文件默认返回 `Cache-Control: max-age=600`。每次修改 `web/` 下任意前端文件（HTML / CSS / JS），发版前**必须同步更新以下 4 处版本号并保持一致**：

1. `web/version.json` 中的 `"v"`（如 `"20261223h"`）
2. `web/app.js` 中的 `APP_VERSION`
3. `web/index.html` 中的 `style.css?v=...` 与 `app.js?v=...`
4. `web/sw.js` 中的 `SW_VERSION`（`econradar-pwa-vN` 递增）

Service Worker 与更新约束：
- `web/sw.js` **禁止**把 HTML / CSS / JS / `version.json` 写入 Cache Storage，也不回退旧页面缓存；`activate` 时清空全部历史缓存，`fetch` 直接 `fetch(req.url, { cache: 'no-store' })` 穿透 HTTP 缓存直连网络；
- `web/app.js` 注册 SW 必须带 `{ updateViaCache: 'none' }`，并在打开、切回前台、手动刷新时保留 `version.json` 自动检测更新并在原网址直接重载。

## 4. Cloudflare Workers 接口与双端上线核验红线

- **严禁跨请求共享 Promise / I/O**：`sync/functions/api/**` 中只允许缓存纯 JSON 数据对象（如 `memSnapshot` / `memModules`），**严禁**在模块全局保存跨请求 `Promise`（如单飞锁 `inflightRefresh`），否则客户端断连会触发 Cloudflare `handle_cross_request_promise_resolution` 导致实例永久 502 刷新失败。
- **按模块分域独立 KV 存储**：分阶段刷新接口 `/api/data?scope=core|fundflow|industries|bonds_macro` 须各自读写独立的 KV key，严禁多并发分域请求同时 Read-Modify-Write 同一个全量快照 key 引发数据覆盖。
- **修改 `web/**`**：推送 `main` 触发 GitHub Pages 部署，等待 `gh run watch` 成功，并用不带参数的 `curl https://wentao-hu.github.io/econradar/` 实测线上生效。
- **修改 `lib/**` 或 `sync/**`**：推送 `main` 之外，**必须同步重部署 Cloudflare Pages Functions**：
  ```bash
  cd sync && npx wrangler pages deploy public --project-name econradar-sync --branch main --commit-dirty=true
  ```
  并**模拟中断后再连续实测 ≥2 次**分域与全量接口（`scope=core` / `scope=fundflow` / `scope=industries` 与 `/api/data?force=1`），确认每次均 HTTP 200 且全源正常。
