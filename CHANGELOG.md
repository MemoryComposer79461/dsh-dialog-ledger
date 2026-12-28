# Changelog

## 2.1.2 — DSH 0.4.0-rc.1 兼容（2026-12-28）

### Changed

- `engines.dsh` 由 `>=0.3.0-rc.4 <0.4.0-0` 放宽为 `>=0.3.0-rc.4 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0`，同时支持 DSH 0.3.x 与 0.4.x（原范围会把 0.4.0-rc.1 判为不兼容）。
- 核对 0.4.0-rc.1：`ctx.tools.register`（`output.schema/render` + `execute(args, exec)`）、`webServer.register({kind:'exact', path, resource})`、客户端 `sidebar.panellist` / `main` / `locale`、`session.v4.jsonl.zstd`（zstd 多帧、`SESSION_FORMAT_VERSION=4` 及所消费事件字段）均保持兼容，代码无需修改。

### Verified

- 0.4.0-rc.1 / Windows 实机：插件行 active；3 个工具（`ledger_search` / `ledger_turn` / `ledger_health`）注册并可调用，`ledger_health` 返回 `ledgerOk:true`、6 行 / 4 会话 / 0 errors，且已对 0.4.0-rc.1 的实际会话日志完成首轮 ingest；6 条 webServer 路由已注册（匿名 401，未知路由 404）；`sidebar.panellist` 出现 `id=dialog-ledger`（active）。
- `node --test test/`：12/12 通过（Node v26.15.1）。

## 2.1.1 — 检索栏宽度微调（2026-12-23）

### Changed

- 面板检索栏布局：限定「对话范围」下拉宽度（220px，超长标题省略显示，悬停 title 可看完整标签），把主行空间让给检索框（`flex: 1 1 480px`）。不再被最长会话标题撑宽而挤占检索输入框；不改筛选逻辑与 API。

## 2.1.0 — 对话范围筛选（2026-12-23）

### Added

- 面板新增「对话范围」下拉：默认「全部对话」，也可指定账本里的某一个会话（显示短 id、首轮标题、轮数）。选中后 `/search` 带 `sid`，只返回该会话的轮次；切换范围立即重新检索。
- 只读 `GET /dialog-ledger/api/sessions`（`listSessions`）：按最近活跃排序返回 `{sid, title, turns, firstTs, lastTs}`；`title` 取该会话最早一轮的标题，没有则回退到首个非空标题。
- `test/panel.test.mjs`（2 项）：会话清单的标题 / 轮数 / 时间范围 / 排序；`sessions` 路由与 `search?sid=` 范围过滤（经真实 `createPanelResource` 请求走一遍）。
- 测试 `npm test`：**12/12 通过**（原 10 项 + 新 2 项；Node v24.21.0）。

## 2.0.0 — 2026-12-22

v2 精简重构：从“账本 + 周账 + 审计外挂”收敛为 **个人会话查账 / 记忆插件的证据检索层**。

### Added

- 整轮证据包：用户消息、提示词注入 / 非 user 输入（按 kind 分组计数）、Agent 文本回复、reasoning（默认不返回）、工具调用与结果、文件相关动作、错误、citation。
- 全文检索（`ledger_search`）：SQLite FTS5 trigram + 短词 LIKE 回退；`query` / `from` / `to` / `days` / `month` / `sid` / `order` / `limit` / `cursor`；默认最近优先。
- `ledger_turn` 的新参数：`includeReasoning`、`full`、`neighbors`。
- `ledger_health` 返回当前调用方 `sessionId`。
- 极简只读面板：搜索 + 证据详情 + 导出 MD + 复制引用；5 条 API（ping/search/turn/health/export）。
- `tools/migrate-v1.mjs`：v1 root → 干净 v2 root，保留 code/seq/ts/sid，校验 attachment sha256，重建索引。
- `test/`（10 项 node:test；`npm test` → `node --test test/*.test.mjs`）。

### Changed

- 证据存储为 zstd 压缩 JSONL；去掉 `assistant/message.data.stream` 重复流块；不再生成常驻 MD。
- 搜索索引正文改为有界视图：用户全文、注入/Agent/工具预览有上限；完整证据保留在 `.jsonl.zst`。索引体积从约 112 MB 降至 46 MB（2070 轮样本）。
- `month` 按轮次发生月过滤（v1 按会话开始月，导致跨月新轮次搜不到）。
- `trigger` 与 `sourceKinds` 写入 ledger 行（user / plugin / schedule / agent / subagent / other）。
- 配置从 27 键减为 4 键：`root`、`enabled`、`intervalSeconds`、`offsetMinutes`。
- 包引擎范围为 `>=0.3.0-rc.4 <0.4.0-0`（已在 DSH 0.3.0-rc.4 实测）。
- 版本 2.0.0。

### Removed

- 周账 xlsx、十列模板、封板/补记、月账、收据、目录、体检、报告、tick metrics、读日志、对账 gate、交接/清理/库外锚、旧文档/证据/交付物与旧测试套件。
- MD 常驻落盘（仅通过 `/export` 按需渲染）。
- v1 的 `Config` schemastery 声明（真机上解析不到，故不再声明）。

### Fixed

- 按月检索失效（D-4）。
- `ledger_search` 仅匹配元数据、无内容检索。
- `ledger_search` 结果默认取最旧 limit 条（现在默认最近优先）。
- `ledger_health` 不返回当前 sessionId。
- 跨月会话的 `month` 归类。
- `npm test` 原为 `node --test test`，在 Node 24.21.0 上无法定位测试（0 通过、1 失败）；改为 `node --test test/*.test.mjs`，10/10 通过。
