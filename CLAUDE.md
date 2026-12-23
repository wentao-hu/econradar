# EconRadar 项目规则

## 1. 手机网页端最高优先级（每轮改 UI/前端必守）

- **手机网页端（iOS Safari / Android Chrome / 添加到主屏的 PWA）是最主要的日常浏览端**，Mac 网页端与手机网页端共用 `web/`，任何视觉、交互或功能改动都**必须优先完成手机网页端适配**，绝不允许只做桌面端效果而遗漏移动端。
- 手机端展示首要保证三点：
  1. **代码实时最新**：推送上线后，手机端打开、从后台切回前台或点击刷新时能立即切到最新前端代码，不滞留旧缓存；
  2. **界面简洁、美观、清晰**：无多余装饰文字、无文本截断或元素重叠、避免同卡内无关色块冲突、优先保证首屏一屏信息密度与易读性；
  3. **多宽度断点完整覆盖**：改布局或字号时须同时核对主流手机宽度（375px / 390px / 393px / 430px）、窄屏（≤360px）与 Mac 桌面端（1280px~1440px+）。

## 2. 前端发版防旧缓存硬规矩（四处版本号同步递增）

GitHub Pages 对静态文件默认返回 `Cache-Control: max-age=600`。每次修改 `web/` 下任意前端文件（HTML / CSS / JS），发版前**必须同步更新以下 4 处版本号并保持完全一致**：

1. `web/version.json` 中的 `"v"`（如 `"20261223g"`）
2. `web/app.js` 中的 `APP_VERSION`
3. `web/index.html` 中的 `style.css?v=...` 与 `app.js?v=...`
4. `web/sw.js` 中的 `CACHE`（`econradar-pwa-vN` 递增）

Service Worker 约束：
- `web/sw.js` 对 `version.json` 必须直连网络且绝不写入或回退缓存；
- 对 `req.mode === 'navigate'` 及 `.html/.js/.css` 静态资源必须直接 `fetch(req.url, { cache: 'no-store' })`，**严禁**对 `navigate` 请求调用 `new Request(req, init)`（会导致 WebKit/Safari 抛错回退旧缓存）；
- `web/app.js` 注册 SW 必须带 `{ updateViaCache: 'none' }`，并在打开、切回前台、手动刷新时保留 `version.json` 自动热检更新链路。

## 3. 双端部署与上线核验边界

- **仅修改 `web/**`**：推送 `main` 分支触发 `.github/workflows/deploy-pages.yml`，必须等待 workflow 成功（`gh run watch`）并用无查询参数 `curl` 实测线上 `index.html`、`version.json` 与 `sw.js` 已生效。
- **修改 `lib/**` 或 `sync/**`**：推送 `main` 之外，**必须同步重部署 Cloudflare Pages Functions**：
  ```bash
  cd sync && npx wrangler pages deploy public --project-name econradar-sync --branch main --commit-dirty=true
  ```
  并 `curl` 实测 `https://econradar-sync.pages.dev/api/data?force=1` 返回的新字段/口径已生效。
