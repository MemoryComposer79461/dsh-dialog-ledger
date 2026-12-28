# dsh-dialog-ledger v2 · 会话证据／查账

个人会话查账 + 记忆插件的证据检索层。

当你想知道“几天前到底做了什么”，或记忆插件（自有记忆库，由 Agent 生成文件）要为“你当时说过 / 做过……”找依据时，v2 会按**内容 + 时间**定位到那一整轮，并给出可引用的 `code`：

- 用户说了什么；
- 出现了哪些提示词注入 / 非 user 输入（按 source.kind 分组）；
- Agent 回复了什么；
- 调用了哪些工具、参数与结果；
- 读 / 写 / 编辑 / patch 了哪些文件；
- 轮次触发来源、时间、错误、citation。

> 只保存 + 检索 + 可引用。**不调模型、不做摘要、不注入上下文、不写记忆库、不做抗篡改。**  
> 版本 2.1.2 · 当前验证环境 DSH 0.3.0-rc.4 / 0.3.0-rc.5 / 0.4.0-rc.1 · Node 24.21.0 / 26.15.1 · Windows。

## 安装

```powershell
# 方式 A：GUI 插件管理器 → Add plugin → 选择本目录 → 启用
# 方式 B：CLI
dsh plugin add "<本目录>"
```

本包用 `dsh.bundle.patch` 挂载 `dsh-dialog-ledger`（loader id/name 与 v1 相同，避免升级残留重复入口）。
升级前请先停止旧的 v1 实例并备份账本；数据迁移见下文。

## 三个只读工具

### `ledger_search`

按内容或时间检索；**默认最近优先**；返回命中片段、`code`、时间、触发来源、工具计数。

| 参数 | 说明 |
|---|---|
| `query`（`keyword`） | 内容检索：用户全文、非 user 输入、Agent 文本、工具名/参数/结果预览、文件路径、标题（索引正文有界，见下文） |
| `from` / `to` | 日期 YYYY-MM-DD（或 ISO）；`to` 含当天 |
| `days` | 最近 N 天（如 3–4 天前用 `days: 4`） |
| `month` | **轮次发生月** YYYY-MM（不是会话开始月） |
| `sid` | 会话 ID；省略 = 全库。当前会话 ID 可用 `ledger_health.sessionId` |
| `order` | `recent`（默认）或 `relevance` |
| `limit` / `cursor` | 默认 20、最大 100；下一页用返回的 `nextCursor` |

返回每行：`{code, ts, sid, turn, status, trigger, title, snippets[], toolsUsed[], counts}`。
全文索引是 SQLite FTS5 trigram（≥3 字走 FTS）；2 字等短词自动回退子串查询。中文、英文、带连字符词（如 `first-person`）均可。

> **索引正文范围（有界）**：用户文本全文；每个注入组最多 1000 字、一组轮次内合计约 10000 字；Agent 文本最多 12000 字；工具名 + 参数（约 400 字）+ 结果预览（约 400 字）合计约 12000 字；文件路径与标题。索引是为了“尽快找到是哪一轮”，**证据文件保留完整原文**，找到 code 后用 `ledger_turn`（或 `full:true`）取整轮。超长工具结果深处的内容不保证能被关键词直接命中；这是用索引体积换检索速度的取舍（压测 2070 轮：46 MB 索引 vs 不裁剪约 112 MB）。

### `ledger_turn`

按 `code` 取**一整轮**的结构化证据：

- `meta`：turn / 起止时间 / 时长 / 结束原因 / trigger / source kinds / 事件统计；
- `user`：`source.kind === 'user'` 的消息；
- `injections`：所有非 user 的 `user/message`（如 `runtime-context`、`time-context`、`skill-catalog`、`plugin:dsh-proactive`、`schedule`、`wechat`、`subagent-settled`、`user-approval` 等）＋轮内 `system/message` / `developer/message`；按 `kind + form + summary + 文本 hash` 分组计数，保留原文；
- `assistant`：全部 assistant 文本块（跨 step）；默认不含 reasoning；
- `tools`：`tool/call` 的名称、callId、参数、`tool/result` 文本与错误标记；
- `files`：由文件类工具参数推导的动作（`read/write/edit/patch/add/delete` 等）＋ `deliverables/presented`；
- `errors`、`delivered`、`counts`、`meta`；外层有 `citation` 与可选 `neighbors`。

参数：`code`（必填）、`includeReasoning?`、`full?`、`neighbors?`（0–3）。
默认视图对超大文本 / 工具结果截断（单块约 6000 字；工具前 15 个、结果各约 1200 字），并在 `truncated` / `toolsOmitted` 中标注；`full:true` 返回完整文本。截断只是输出视图，原始证据文件始终完整。

### `ledger_health`

返回行数、会话数、天数、证据缺失数、坏行/读取错误、索引状态、最近 ingest、以及**调用方 `sessionId`**（来自 `exec.agent.id`）。

工具描述里包含引用规则：为记忆里的断言找依据先 `ledger_search`；取整轮用 `ledger_turn`；回答附 `code`（`ledger://<code>`）与原句；查不到要说 not-found。

## 极简面板

左栏「会话证据／查账」→ 检索框 / **对话范围**（全部对话，或指定某个对话：短 id + 首轮标题 + 轮数；下拉限宽 220px，完整标签见悬停提示与结果计数行）/ 时间快捷（近 3 天 / 近 7 天 / 近 30 天 / 全部）/ 最近优先或相关度 → 结果列表 → 证据详情：
用户、提示词注入（可折叠分组）、Agent 回复、工具调用（参数 + 结果）、文件动作、错误；可复制引用、导出原文 Markdown、查看完整证据 / reasoning。
面板 API 仍为只读、回环 Host + 同源守卫；环境变量 `DSH_DIALOG_LEDGER_PANEL_TOKEN` 可设为外部门令牌。

API 路由（6 条）：`/dialog-ledger/api/ping|sessions|search|turn|health|export`。其中 `sessions` 只读返回会话清单（`sid / title / turns / firstTs / lastTs`，按最近活跃排序），供「对话范围」下拉使用；`search` 本来就支持 `sid=` 过滤。

## 数据与格式

```
<root>/                                 默认 C:\Users\<你>\Desktop\会话账本
  ledger/YYYY-MM-DD.jsonl               # 每轮一行（按轮次发生日落文件）
  ledger/.index/search.sqlite           # 派生 FTS 索引，可重建
  ledger/.state.json                    # v2 扫描状态
  ledger/.lock                          # 单写者锁（mount 期持有）
  evidence/YYYY-MM/<code>.jsonl.zst     # 每轮事实源（zstd JSONL）
```

### ledger 行

```json
{
  "v": 4,
  "code": "20261222-574e8b9ccc07-A-00000003",
  "ts": "2026-12-22T12:25:30+08:00",
  "sid": "session-574e8b9c-cc07-4b53-92bc-527605c282d0",
  "turn": 3, "seq": 3, "status": "ok", "turnState": "closed",
  "trigger": "user", "endReason": "completed",
  "evidence": "evidence/2026-12/20261222-574e8b9ccc07-A-00000003.jsonl.zst",
  "evidenceSha256": "…", "evidenceBytes": 423756,
  "counts": { "events": 1191, "userMessages": 1, "injections": 58, "injectionGroups": 11, "assistantBlocks": 1, "reasoningBlocks": 136, "tools": 186, "toolResults": 186, "toolErrors": 3, "files": 101, "steps": 146, "delivered": 2 },
  "sourceKinds": { "user": 1, "time-context": 2, "first-person-reasoning": 49, "…": 0 },
  "title": "…"
}
```

- `code` 格式不变：`YYYYMMDD-SSSSSSSSSSSS-D-NNNNNNNN`（日期段 = 会话开始日；代差用于 s12 碰撞）；v1 的 code 保持原样，可继续引用。
- `trigger` 由一轮里的 source kinds 推断：`user`（含 `wechat`）/ `plugin` / `schedule` / `agent` / `subagent` / `other` / `unknown`。它只是证据提示，不改变记录范围。
- 一个 `code` 对应恰好一轮；重复扫描靠 `(sid, turn)` + code 幂等跳过。
- v1 老行可被 v2 读取：无 `evidence` 时按 `attachment.path` 找旧的 `原始事件.json`；迁移脚本会把它们转成压缩证据并补新字段。

### 证据文件

- 每轮一个 `.jsonl.zst`：原始事件 JSONL，**去掉** `assistant/message.data.stream`（重放的重复流块，约 1.82 MB / 取样轮次）；其余事件内容原样保留，按行 JSON。
- 压缩：Node 内置 `zlib.zstdCompressSync`。实测取样轮 4.17 MB 原始 JSON → 去重后 2.26 MB → 0.42 MB（约 10%）。**zstd 不是加密**；内容为明文（压缩）落盘，注意隐私。
- 未处理的原始会话日志仍在 `~/.dsh/sessions`；本插件不再写 MD、不再写 xlsx；`/export` 可按需从证据渲染 Markdown。

## 检索口径（修复 v1 的“按月检索无效”）

v1 的 `month` 过滤用的是 **code 日期段 = 会话开始日**；日台账却按轮次发生时间落文件。于是一个 11 月开始、12 月继续的会话，12 月的新轮次归在 11 月，按 12 月搜不到。

v2：

- 台账 `ts` 与检索 `month` 都按**轮次发生时间**（索引里的 `month` 来自 `ts` 前 7 位）；`month=2026-12` 能命中 11 月开始的会话在 12 月的轮次。
- 原文/证据路径仍按 **code 月**（会话开始月），由 ledger 行的 `evidence` 字段直接定位，不再用月份猜路径。
- 日期范围 / `days` 用轮次 `ts`（本地 +08:00 边界）；`order` 默认 recent；`relevance` 走 FTS bm25。
- 搜索正文（FTS `body`）由用户、注入、Agent 文本、工具参数 / 结果预览、文件路径、标题、code 拼成（范围见上）；**reasoning 默认不索引**，`ledger_turn{includeReasoning:true}` 可看，但检索默认不命中。

## 配置（4 键）

```yaml
config:
  root: ''            # 空 = <用户桌面>/会话账本
  enabled: true
  intervalSeconds: 60
  offsetMinutes: 480  # 480 = UTC+08:00；写 ts 与日期边界用
```

v1 的 27 键（weekly/handover/checkup/receipt/cleanup/ingest 等）已移除；不再声明 Schemastery `Config`（v1 的 schema 在真实 profile 中解析为 undefined）。配置如需改，请在 bundle patch 或 profile config 中覆盖这 4 个键。

## 从 v1 迁移

先备份、停 v1、再迁移；迁移脚本只读源目录，将结果写到**新的空目录**：

```powershell
# 1) 备份 (示例；请先确认路径)
Copy-Item -Recurse "<root>" "<root>-v1-backup"

# 2) 停用 v1 (在插件管理器禁用/卸载 dsh-dialog-ledger；确认不再 tick)

# 3) 生成干净的 v2 root
node tools/migrate-v1.mjs --src "<root>-v1-backup" --dst "<root>-v2"

# 4) 校验后换轨：旧 root 改名归档，新 root 放到期望位置 (或 config.root 指向新 root)
# 5) 安装/启用本 v2 包，刷新页面
```

迁移：读取 v1 每行 + `attachment` 原始事件（若行含 `attachment.sha256` 会校验），写压缩证据 + v2 行（code/seq/ts/sid 不变），重建索引。实测本机全量迁移 **3,665 行全部成功、错误 0**（约 176 s，索引 3,665 条）；迁移后 root 约 **177 MB**（证据约 80.7 MB，索引约 93 MB）。迁移后第一次 v2 tick 会从 DSH 会话日志补上 v1 停机期间的新闭合轮；`(sid, turn)` 重复扫描会被跳过。

## 测试与压测

```powershell
npm test             # node --test test/*.test.mjs（12 项：证据/索引/ingest/迁移/工具/面板）
```

- 当前 12/12 通过；无时间依赖断言（不写死 2026-11/12 日期）。
- 2.1.0 新增 `test/panel.test.mjs`（2 项）：`listSessions` 的标题/轮数/时间范围/排序，以及 `sessions` 路由 + `search?sid=` 范围过滤（经真实 `createPanelResource` 请求走一遍）。
- 压测（本机，Electron Node 24.22.3）：weave 素材（2026-11-21，65 MB zstd → 201.5 MB JSONL，67,597 事件，2,071 个 turn/start）在 **73 秒**内完成首灌：**2,070 个闭合轮**全部入账（最后 1 个未闭合轮不入账），**0 errors / 0 warnings**，`maxRSS ~236 MB`，索引 2,070 行。索引重建后 root 合计约 **75 MB**（证据 26.9 MB + 索引 46.4 MB + ledger 约 1.7 MB），原素材 201.5 MB JSONL / 64.9 MB zstd。查询 `微信` 218 条、`memory` 487 条、`待处理问题清单` 0 条（正确——素材里没有该词）；这是裁剪索引正文后的命中数（不裁剪时为 401 / 588 / 0）。二次扫描按 size+mtime 跳过。
- 说明：压测样本包含高度私密的真实对话，仅本机用于验证，不在仓库/测试中收录；测试仅使用合成夹具。

## 范围与已知边界

- 采集范围：DSH `sessions` 下的 `session.v4.jsonl.zstd`（以及既有 v3 只读源）里**完整闭合的 turn**；不产生 turn 的后台/插件工作不在范围。
- 主动唤醒：只要走完整 turn 生命周期就会入账（靠 `turn/start` + `turn/end`），并有 `trigger`（schedule/plugin…）与 `sourceKinds`；非 user 注入在 `injections` 中保留原文。**已用素材中的 schedule/plugin/微信来源验证分类**；实际定时唤醒的端到端测试仍需真机点一个 `schedule`。
- `user` 区只收 `source.kind === 'user'`；`wechat`、`agent-message`、`plugin:*`、`schedule` 等出现在 `injections` 分组里（带 kind）。要看“某个 kind 下的内容”就在注入区展开或搜索。
- 不做日/周总结、不调模型、不做语义/向量检索；周账、封板、收据、目录、体检、报告、读日志、对账 gate 已删除。细节/统计按需看 `ledger_health`。
- 仍依赖 DSH 的 zstd 帧与 session.v4 格式；格式变化时 `readTurnsFrom` 会 fail-closed 并在 `.state.json` 的 `lastStat.errors` / tick 日志报告；当前已验证 0.3.0-rc.4 与 0.4.0-rc.1。
- 默认全量扫描会话文件（按 size+mtime 缓存 skip）。大文件增长后每次变更会重扫该文件；压测的 65 MB 单次约 73 s（其中包含为新增 2,070 轮生成证据 + 索引 + 写入）。这是目前“简单可靠”的取舍；后续可加断点续扫。
- v1.0.0（2026-11-22）是历史初版，仅留作追溯：其 tag 指向初版提交，不含当日晚些时候的客户端注册 id 修复（`9379f86`）与 MANIFEST 重算（`18ce774`）。安装与升级请使用本版本 2.1.2。
- 仅本地单用户；锁为同 root 单写者；无云同步/多端合并/加密功能。
