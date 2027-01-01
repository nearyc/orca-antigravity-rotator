# Orca ADE 多平台账号轮换与测智管理插件

> [!NOTE]
> **2 分钟快速上手指南（中文完整版）**
> 本插件原生运行在 Orca ADE 内，统一管理 **Antigravity / Codex / DeepSeek (`dsh`) / 代理监控 / 号池监控** 五大工作流，支持 24h 临期高加成打分、Codex Cockpit 托管模式、零请求静置 3 天隔离闭环、`q1` 自动测智与号池整体移入/移出管理，以及客观号池监控（含 Astra/Neon/Helium 用量与剩余亿 Token 测算）。

---

## 1. 快速安装与面板总览

### 安装与打开
```bash
git clone https://github.com/Syharipf/orca-agy-rotator.git
cd orca-agy-rotator
orca plugin validate .
orca plugin dev load .
orca plugin open local.antigravity-rotator
```

### 面板 5 个页签
| 页签 | 核心功能 |
|---|---|
| **Antigravity** | 多账号 5h/周额度监控、24h 临期加权打分与自动切换、API 保底（`modelProvider: gemini`）自动恢复、每号独立代理出口与健康避开 |
| **Codex** | 双模式：直连轮换（含重置券防浪费与 API 网关 SSE 保底）/ **Cockpit 托管模式**（Pool 三色汇总、Pelican 串行自动测智、3 天零请求静置隔离、`q1` 号池整体移入/移出） |
| **DeepSeek** | 统一管理 `~/.dsh` 各 Profile（`web`/`acp`/`desktop`/`dsh-tui`）的模型开关、在线编辑、测活、快捷特性与快照一键回滚 |
| **代理监控** | 本地 Mihomo 仪表盘联动、自定义出口池管理、Google 定位防送中检测与锁区一键换节点、ProxyBridge 进程级代理与 `agy` 透明代理包装器状态 |
| **号池监控** | 纯客观汇总 Codex（`GPT-6.3 Astra`）与 Antigravity（`Gemini 4 Neon / Helium`）双池水位与预计剩余/已用亿 Token、**4 项软并发推荐与二次确认手动覆盖**、`q1` 保底状态、三源重置情报、策略变更记录、可手调每周额度基线、`rotator_monitor` MCP 与免手动刷新 Orca 主/辅会话绑定 |

---

## 2. 24h 临期高加成打分与切换策略

### 评分与临期倾斜规则
所有可用账号在过滤掉已跳过/过期/低额账号后，按综合分排序：
- **基础分**：`baseScore = (5h% / 100) × (0.45 + 0.55 × 周% / 100) × min(1, 周% / 15)`（避免只剩极少周额度的号虚高）；
- **24h 临期高加成**（距周重置 `≤ 24h`）：按 `u = 1 - hoursLeft/24` 叠加 **`+50 ~ +100` 分**（乘 `min(1, 5h% / 30)` 防止空壳抢占），卡片自动标 **`临期优先`**；
- **1~3 天温和倾斜**（`24h < hoursLeft ≤ 72h`）：按临近程度轻微加分（最高 `+8`），优先消化即将过期的额度。

### 两种切换策略（Antigravity 与 Codex 设置均支持）
- **`低额+临期`（默认）**：平时稳用当前号不乱跳；仅在 `5h < 阈值` / `周 < 阈值` 时立即切换，或在当前号停留满 **15 分钟** 且池内出现 24h 临期更高分号时提前抢占。
- **`定时择优`（可配间隔 `5~1440` 分钟，默认 `60m`）**：切到「定时择优」后下方自动显示 **`定时择优间隔`** 输入框，变更即自动保存并在策略摘要中实时显示（如 `定时 30m`）。低额会立即切；额度充足时用满设定分钟数且存在更高分候选才择优切换。

---

## 3. Codex Cockpit 托管模式

插件检测到 `~/.codex/config.toml` 指向 Cockpit 本地网关（`model_provider = "codex_local_access"`，或自定义/OpenAI Base URL 指向 `codex_local_access.json` 中的启用本地端口）时，自动进入 **Cockpit 托管模式**：
- **自动停用双控**：禁用插件侧手动切号、自动轮换与 API 保底切换，避免与 Cockpit 路由器冲突；
- **有效汇总三色条**：顶部 `有效汇总` 仅统计**池内非 API Key 且有效**的 OAuth 账号剩余 5h/周总额，按平均余量自动显示 **绿（≥30%）/ 黄（10~29%）/ 红（<10%）** 进度条；
- **筛选胶囊**：账号列表顶部提供 **`全部` / `池内` / `池外` / `弱智隔离`** 快速筛选，右侧附 **`复测弱智号`** 按钮（自动跳过正在静置 3 天的隔离号）。

---

## 4. Codex 自动测智与 3 天零请求静置闭环

启用托管模式后，插件自动调用 Cockpit CLI（并发固定为 **1** 串行，遇到活跃 Pelican 任务自动静默退避）执行降智巡检：
1. **常规巡检**：仅测池内且 5h 额度 `≥ 15%` 的 OAuth 账号，随机错峰 `30~60` 分钟执行 1 次 Pelican 指纹检测；
2. **初判降智**：识别为非目标模型 / `luna` 降智 / 低置信度且首字超时（`> 15s`）时，立即移出 API 池并打 **`弱智`** 标签，进入 `2m` 复测（`429/401/unscorable` 视为无定论不误判）；
3. **连续 2 次降智 → 3 天零请求静置**：自动追加 **`隔离3天`** 标签，并自动通过 `node:sqlite` 事务校验在 Cockpit `account_groups.sqlite` 中创建 **`降智隔离`** 分组（`quotaAutoRefreshMinutes: -1`，关闭自动刷新），将账号移入该分组实现 100% 零请求静置 3 天；若面板顶部提示分组尚未创建，也可点击蓝条上的 **`一键创建分组`** 立即创建；
4. **自动纳管存量隔离号**：每轮巡检及点击「复测弱智号」前，会自动扫描 Cockpit 中不在池内且带有 `隔离3天` 标签的存量账号，自动纳入 `3 天` 静置倒计时（幂等不重复记日志）；
5. **满 3 天自动复活**：期满后移出 `隔离3天` 标签与分组，连续 **3 次全真** 通过才摘除 `弱智` 标签并自动回池；近 7 天内再次隔离将标记红框 **`惯犯`**。支持随时点击卡片 **`提前复活`** 或顶部 **`复测弱智号`**。

---

## 5. `q1`（公司 API）独立 `lmfpd` 测智与按需兜底号池管理

针对公司 API 供应商 `q1`，插件不再使用本地透明中转代理，改为通过 Cockpit 官方 CLI（`api-service add/remove/members`）管理 `q1` 账号进出 Codex 号池（**默认「按需兜底」模式**，可切换回「常驻池内」模式）：
- **按需兜底（默认 `on_demand` · 纯数量判定）**：由于 Cockpit CLI 无路由优先级 / `isBackup` 接口，健康 `q1` 默认在池外**健康待命**，不与 Plus 抢流；入/退池统一采用与 Codex 卡片同源的 **OAuth 可用号数 + 5h 可用 Token 数量**（每号取 `min(5h, 周)`，自动兼容 Plus/Pro/Team 混池，不再看百分比）：默认可用 `≤ 1` 号或 5h 可用 `< 0.25 亿` 自动 `api-service add` 拉入兜底（`unknown` 先测智不盲入），回血达 `≥ 3` 号且 5h 可用 `≥ 0.75 亿` 并满足最小驻留防抖（默认 `5m`）后自动 `api-service remove` 退回池外待命；
- **小号池自动适配与四档自适应测智**：默认开启 `autoScaleSmallPool`，当真实号池总量偏小时按实际 OAuth 号数与 5h 满容**仅向下封顶**入/退/预警/休眠阈值（1~6 号池平滑运行不锁死、16/30 号大池精确沿用绝对数量，可关闭以严格按配置绝对值执行）；默认开启 `adaptiveCadence`，按四档自动调频——**实战护航/池内** `30~50m`、**临近见底**（`< 0.80 亿` 或 `≤ 2 号`）`45~75m`、**正常充裕** `2~3h`、**极度充裕**（`≥ 2.00 亿`）`4~6h`，含骤降提前预检（`> 60m`）、断崖见底新鲜度兜底（`> 90m`）及降智冷却底线保护（全项均可在面板按「亿」与分钟自定义）；
- **手动固定与退回待命**：手动点击「移入号池」在按需模式下会固定留在池内（不被回血自动撤出），可随时点击「退回待命」在不误标降智的前提下移回池外；降智确认始终拥有最高优先级，立即移出且严禁在见底（含 `0` 号可用）时入池；
- **账号自动发现与护栏**：仅作用于 `API_KEY` 类型账号（单个自动绑定，多个优先匹配 `isBackup: true`，仍歧义时需在面板手动选择），严禁移出任何普通 OAuth Codex 账号；
- **检测与号池闭环**：每次测智默认执行 **2×5**（2 轮 × 每轮 5 样本）检测；若前两轮检出降智，立即补测 **第 3 轮**；第 3 轮仍检出降智（含 `not_model`）则移出号池并立即复核成员态，随后按 `2~3h`（休眠档自动跟档拉长且收紧不低于最小冷却）复测，连续 2 轮满样零错全真后（按需模式下若 OAuth 充足则回到健康待命，见底则立即入池；常驻模式下直接移回号池）；
- **不误封与迁移提示**：`near_miss`、`batch_error`、`missing_upstream_url`、`missing_api_key` 绝不移出；若检测到 Cockpit `codex_model_providers.json` 中 `q1` 的 Base URL 仍指向旧本地回环端口，面板会显示琥珀提醒条并支持一键复制已保存的上游地址；
- **密钥零落盘**：`q1` API Key 仅按 `ANTHROPIC_API_KEY` → `Q1_API_KEY` → `codex_model_providers.json` 顺序读取至内存，严禁写入日志、插件存储或快照返回。

---

## 6. 常见排错

- **迁移提醒（旧本地代理地址）**：若旧版本曾将 Cockpit → 模型供应商 → `q1` 的 Base URL 改到本地回环端口，请在 Cockpit 中将其改回真实上游地址（可点卡片中的「复制上游地址」一键复制）。
- **找不到 Cockpit CLI / 自动测智不可用**：确认已安装 Cockpit Tools（默认检测 `%LOCALAPPDATA%\Cockpit Tools\cockpit-cli-bundled.exe`），或在环境变量中指定 `COCKPIT_CLI_PATH`。
- **自动建 `降智隔离` 分组降级提示**：需 Node.js 支持 `node:sqlite` 且 Cockpit `account_groups.sqlite` 处于 `user_version = 1`；若环境不支持或数据库版本变更，插件会自动安全降级为「仅标签隔离」，不崩溃也不破坏数据库。
- **`q1` 检测提示 `lmfpd` 预热或失败**：确认本机已安装 `bun` 与 `bunx`。首次执行会自动运行 `bunx lmfpd@latest --help` 预热缓存；如网络受限，可先在终端手动预热一次后再点 **立即测智**。
- **测试命令（Node 插件 + Python 守护进程）**：
  ```bash
  node --test test-codex.mjs test-worker.mjs test-deepseek.mjs test-mihomo-nodes.mjs test-codex-iq.mjs test-q1-pool.mjs
  python3 test_rotator.py
  ```

---

## 7. 号池客观监控台、Astra/Neon/Helium 用量与剩余亿 Token 测算、三源重置情报与主/辅会话联动

面板第 5 个页签 **号池监控** 不设固定档次（无“保守 / 全速 / 冲刺”标签），直接展示客观双池现状与 4 项软并发推荐：

### 当前并发推荐（4 项软推荐 + 二次确认手动覆盖）
- 顶部独立展示 **`Astra 推荐` / `Helium 推荐` / `Neon 推荐` / `Web Neon 推荐`**（含对应模型 Bot、worker 与子代理；仅软推荐，非卡死上限）；
- **权限边界**：HTTP/MCP（`rotator_set_recommendation`）**仅支持主会话记录软推荐（无手动强推主会话权限）**，手动覆盖与二次确认推送仅限 Orca 面板；
- 用户可在面板点击 **`手动覆盖`**，填写 4 项数值与可选原因后，**须经变更前后对比二次确认**，点击 **`确认覆盖并通知主会话`** 才会携带 `expectedVersion` 落盘并立即推送给已绑定的主会话（未绑定主会话时仅落盘记录不发通知）；
- **版本冲突与持久化保护**：若遇到并发版本冲突（`version_conflict`）或写入失败（`storage_error`），确认面板不会静默关闭，会在状态栏与确认区内红字显示原因（冲突时自动刷新最新快照供核对后再确认）；历史条目对推送失败（`pushStatus === 'failed'` 或 `pushError`）显示 **`推送失败`** 红标与悬停原因。

### 双池客观现状（Codex + Antigravity）
- **Codex 现状（`GPT-6.3 Astra`）**：展示套餐构成（如 `16 Plus · 隔离 6`）、公司 `q1` 保底徽章（`q1 正常` / `q1 惊险` / `q1 降智已移出` / `q1 已移出` / `q1 未测`）、5h/周均余双进度条与最早回血倒计时、**预计剩余 Token（周剩 / 5h 可用 / 预计续航）**、**今日已用总 Token（池内 / API / 真实缓存命中率 / 7日汇总）** 以及单行重置情报条；
- **Antigravity 现状（`Gemini 4 Neon / Helium`）**：展示套餐构成（如 `7 AI Pro`）、`Helium 2×` 换算标、5h/周均余双进度条与最早回血倒计时、**预计剩余 Neon（同步换算 `≈ X 亿 Helium` 与 5h 可用）**、**今日已用总 Token（Neon / Helium / 真实缓存命中率 / 7日汇总）** 以及单行重置情报条；
- **新鲜度与部分缓存提示**：分池快照过期时会展示 **`数据陈旧`** 徽章；用量存在未读缓存时会追加 **`部分缓存未读`** 提示；Codex 与 Antigravity「今日已用」均展示真实今日缓存命中率（无输入记录时自动省略，不伪造 `0%`）；当日扫描回退旧缓存（`usage.available === true && usage.stale === true`）时追加 **`缓存偏旧`** 并注明非最新实时读数；不可用且 `stale === true` 时精准区分原因——仅 `staleReason === 'day_rollover'` 显示 **`缓存已跨日过期，等待刷新`**（绝不把昨日数值标作今日），其余读取超时或失败显示 **`用量读取超时或暂不可用，等待刷新`**；已过期的 `localJumps` 不再亮绿展示；顶部 **`刷新`** 遇到部分来源失败会直接透传 **`部分刷新失败：...`** 告警；
- **Cockpit 只读日耗统计**：用量数据直接来自本机 Cockpit 只读统计；未安装或不可达时对应数字格显示 **`仅 Cockpit 可统计`**，不影响其余水位监控。

### `rotator_monitor` MCP 与只读本地接口
- 监控页顶部紧凑操作条提供 **`MCP :18472`** 一键复制按钮，复制地址 `http://127.0.0.1:18472/monitor`（对应 MCP 工具 **`rotator_monitor`**，端口跟随 `controlPort`），供任意 Orca 会话或脚本直接 `GET /monitor` 读取客观号池快照。

### 5 张默认折叠卡片与全插件折叠态持久化
第 5 页签以下 5 张卡片默认全部收起，全插件所有 `<details>` 折叠卡片均具备唯一 `data-collapse-key` 并通过 `localStorage` 持久化展开/折叠状态（含设置、日志、历史、使用说明、代理监控 5 张卡片及 DeepSeek 各 Provider 分组，点击 `+ 新增` 不触发折叠）：
1. **三源重置情报**：折叠摘要行直接显示 `codex-reset` / `geminireset` / `si-reset` 在线状态圆点与最新摘要；展开后默认显示最新 **4 条**，每条正文默认 **2 行省略**（点击可展开全文）；仅未过期的本机异常同步回血（`localJumps`）会在顶部显示 1 行亮绿色实锤提示条；
2. **策略变更记录**：折叠摘要行显示变更条数与最近 1 次来源和时间（如 `主会话 · 5m前` / `手动 · 刚刚`）；展开后按时间倒序展示所有主会话回写与手动覆盖记录，含来源徽章、`已通知主会话` 绿标或 **`推送失败`** 红标（悬停查看原因）、4 项数值前后对比及变更原因；
3. **每周额度基线（手动校准）**：支持按 Codex 与 Antigravity 两组用「亿 Token」和「%」手调并严格校验前后端对齐范围（超界直接红字提示不静默截断）：`Codex Plus 周额度` **`0.1~50` 亿**（默认 `1.4` 亿 Astra）、`Codex 5h 占周比` **`5~100%`**（步长 `0.5%`，默认 `16%`）、`AGY Pro 周额度` **`0.1~50` 亿 Neon**（默认 `2.6` 亿 Neon）、`Helium / Neon 倍率` **`0.5~10×`**（默认 `2×`）、`AGY 5h 占周比` **`5~100%`**（步长 `0.5%`，默认 `25%`），占周比回显保留 1 位小数（如 `16.5%`）；点击 **保存基线** 后立即重算上方预计剩余额度，亦支持一键 **恢复默认**；
4. **Orca 主/辅会话绑定与波动提醒**：切到 **号池监控** 页、展开本栏或聚焦下拉框且缓存超过 **5 分钟 TTL** 时自动静默刷新本机 Orca 会话（右侧保留 `↻` 强制刷新）；主会话下拉保留 `默认（优先 Home 会话）`（`value=""`），辅会话目标会话下拉明确区分 3 种选项——**`不绑定 / 解绑（停发）`（`value=""`）**、**`每次新建独立会话（new）`（`value="new"`）** 与已有会话列表，前端不再把空串回退为 `'new'`，已选空且未保存时刷新不会复活旧绑定。下拉列表保持 **Home 置顶 + 最近活跃降序** 并标注活跃度；存在未保存的会话修改时同步禁用 **`发测试 3 行卡`** 与 **`派辅会话研判`** 防止误发旧目标，保存失败时保留未保存态并红字报错。支持开关后台监控、重大波动提醒推送主会话（冷却 `10~360m`，默认 `45m`；上限 `1~10` 次/天，默认 `3` 次）与自动唤醒辅会话研判（每日 `0 / 1 / 2` 次）；
5. **监控与推送审计日志**：集中记录监控刷新、情报抓取、推送计数、辅会话研判与异常信息，支持一键清空。

---

## 原项目概览（英文原档）

# Orca ADE Antigravity Auto-Switcher

> [!CAUTION]
> **DISCLAIMER & TERMS NOTICE**
> - **No Request Proxying & No Credential Storage:** This tool does not proxy requests or redirect network traffic, nor does it store, intercept, or manage user credentials. It only invokes the local `orca` CLI and reads local system status and log files.
> - **Terms of Service Compliance:** Automated account switching to circumvent quota limits may violate service provider Terms of Service (including Google Antigravity Additional Terms). This tool does not guarantee immunity from policy enforcement, quota restrictions, or account actions.
> - **Intended Usage:** Use solely with your own legitimately acquired paid accounts. All usage is at your own risk.
> - **Non-Affiliation:** This project is an independent community utility and is not affiliated with, endorsed by, or sponsored by Google or Orca.

Background failover daemon and native Orca ADE v2 plugin for automated account rotation and session continuation on the Antigravity (`antigravity`) agent runtime.

---

## Technical Background

In Orca ADE, multi-account authentication for the Antigravity agent is managed through the `orca account` subsystem:
- `orca account list --agent antigravity --json`: Reports registered accounts along with session and weekly quota consumption metrics (`usedPercent`).
- `orca account select --agent antigravity --account <id|email>`: Selects the active account used for subsequent agent invocations on the host.

Orca ADE does not provide native automatic account failover. When an active Antigravity account reaches its API quota or returns a rate limit error (`HTTP 429 Too Many Requests` or `RESOURCE_EXHAUSTED`):
1. Execution halts in the active terminal session.
2. The user must manually query `orca account list` to locate an account with available quota.
3. The user must execute `orca account select` to re-bind the host credentials.
4. The user must manually submit a prompt to the active agent terminal to resume execution.

This project implements an automated, event-driven supervisor that handles rate-limit detection, account rotation, credential synchronization, and terminal session re-triggering without manual intervention.

---

## System Architecture

```text
+--------------------------------------------------------------------------------+
|                                Orca ADE Host                                   |
|                                                                                |
|  +--------------------+    NDJSON Logs    +---------------------------------+  |
|  | Active Antigravity | ----------------> | Streaming Log Watcher           |  |
|  | Terminal Session   |                   | (Line-buffered regex scanner)   |  |
|  +--------------------+                   +---------------------------------+  |
|            ^                                               |                   |
|            | Resume Command                                v                   |
|            | ("lanjutkan pengerjaan")     +---------------------------------+  |
|            +----------------------------- | Failover & Safety Controller    |  |
|            |                              | - Cooldown gate (30s)           |  |
|            | Settle Delay (2.0s)          | - Sliding-window circuit breaker|  |
|            |                              | - PID file lock enforcement     |  |
|  +--------------------+                   +---------------------------------+  |
|  | Host Keyring       | <----------------                  |                   |
|  | Credential Store   |   orca account select              v                   |
|  +--------------------+                   +---------------------------------+  |
|            ^                              | Account Manager & Quota Ranker  |  |
|            |                              | - Reads session/weekly usage    |  |
|            +----------------------------- | - Selects lowest % used (0%)    |  |
|                   orca account list --json+---------------------------------+  |
+--------------------------------------------------------------------------------+
```

### Operational Workflow
1. **Detection (Daemon vs Plugin Differences):**
   - **Python Daemon:** Combines reactive and proactive scanning. Continuously monitors host log streams (`~/.config/orca/logs/main.trace.ndjson`, `daemon.log`, ACP brain transcripts) for `RESOURCE_EXHAUSTED`, `HTTP 429 Too Many Requests`, and quota limit patterns, in addition to background polling.
   - **Orca Plugin (`src/worker.mjs`):** Operates within Orca's extension sandbox without raw log file access. It detects quota exhaustion strictly via periodic polling of `orca account list --agent antigravity --json` and runtime event subscriptions (`agent.status.changed`, `agent.activity.changed`).
2. **Account Selection:**
   - Accounts are ranked by available quota using Orca's native integer scale (`usedPercent: 0-100`).
   - Prioritizes accounts with `usedPercent == 0` for both session and weekly windows.
   - If all accounts are exhausted, computes the shortest reset epoch (`resetsAt`) and holds execution safely until the nearest reset window opens.
3. **Failover Execution:**
   - Invokes `orca account select --agent antigravity --account <target_id>` via IPC.
   - Applies a configurable 2.0-second settle delay to allow OS keyring credential flush.
4. **Session Continuation:**
   - Resolves the active, writable agent terminal handle via `orca terminal list --json`.
   - Dispatches a continuation trigger (`orca terminal send --terminal <id> --text "lanjutkan pengerjaan tadi" --enter`) to resume autonomous execution.
5. **Safety Guardrails:**
   - **Cooldown:** Enforces a minimum interval (default: 30 seconds) between switch operations.
   - **Circuit Breaker:** Halts rotation and issues a system notification if switch frequency exceeds 5 transitions within 180 seconds.
   - **Process Lock:** Single-instance concurrency control via `/tmp/orca-agy-rotator.lock`.

---

## Components

The repository provides two deployment targets that can run independently or in tandem:

### 1. Linux Systemd User Daemon (`rotator/`)
- Pure Python 3.10+ service utilizing standard library modules (zero external dependencies).
- Runs under `systemd --user` as a persistent background supervisor.
- Real-time NDJSON log streaming and brain transcript regex scanner detecting `RESOURCE_EXHAUSTED` / `HTTP 429` errors.
- Provides interactive terminal monitoring (`main.py live`) and CLI operational controls.

### 2. Native Orca ADE Plugin v2 (`orca-plugin.json`)
- Conforms to Orca ADE Plugin Manifest v2 schema (`execution: "trusted-worker"`).
- Background worker (`src/worker.mjs`) monitoring quota and workspace status via polling (`orca account list`) and ADE runtime events (`agent.status.changed`).
- Native sliding-window circuit breaker (5 switches in 180s) and cooldown protections.
- Sidebar UI panel (`panel/index.html`) using native Orca design tokens (`var(--orca-*)`).
- Token telemetry with rough cost estimation (configurable assumptions) and cached stream parsing.
- Status bar item displaying real-time active account quota.
- Built-in Privacy Mask toggle to sanitize account identifiers for screencasts.

---

## Platform Compatibility & Installation

### Supported Environments
- **Native Orca ADE Plugin:** **Cross-Platform** (Linux, macOS, Windows / WSL). Runs directly inside Orca ADE's runtime environment via Node.js `trusted-worker` and standard Orca host APIs (`notifications.show`, `terminal.sendText`).
- **Python Daemon & CLI:** Linux (systemd user daemon), macOS (launchd / foreground CLI), and Windows (WSL / standard Python 3.10+).

### Prerequisites
- Python 3.10 or newer (Standard library only; zero external pip dependencies)
- Orca ADE (`>= 1.4.248`) with authenticated Antigravity accounts (`orca account add`)
- Desktop notifications: `notify-send` (Linux) or native AppleScript (`osascript`, macOS)

### Method A: Native Orca ADE Plugin

1. Clone repository:
   ```bash
   git clone https://github.com/Syharipf/orca-agy-rotator.git
   cd orca-agy-rotator
   ```

2. Validate manifest:
   ```bash
   orca plugin validate .
   ```

3. Load plugin in development mode:
   ```bash
   orca plugin dev load .
   ```

4. Open the panel in Orca:
   ```bash
   orca plugin open local.antigravity-rotator
   ```

### Method B: Linux Systemd User Service

1. Register and enable the systemd service:
   ```bash
   ./main.py install-service
   ```

2. Verify operational status:
   ```bash
   systemctl --user status orca-agy-rotator.service
   ```

3. View real-time service logs:
   ```bash
   journalctl --user -u orca-agy-rotator.service -f
   ```

To uninstall:
```bash
./main.py uninstall-service
```

---

## CLI Reference

The unified CLI entrypoint `main.py` provides system management and interactive monitoring:

```text
Usage: ./main.py [COMMAND] [OPTIONS]

Commands:
  status               Display daemon status, active quota, and active terminal handles
  accounts             List registered accounts ranked by quota usage
  accounts --mask      List accounts with email masking enabled
  live                 Launch interactive real-time terminal UI (TUI)
  switch               Trigger immediate rotation to lowest-usage candidate
  switch <account>     Switch explicitly to a designated account ID or email
  switch --dry-run     Simulate candidate evaluation without switching keyring
  resume --dry-run     Test active terminal detection and resume formatting
  test-notify          Send a test desktop notification
  run                  Run supervisor in foreground (debug mode)
  install-service      Register and start systemd user service
  uninstall-service    Stop and unregister systemd user service
```

### Live TUI Monitor Sample
```text
===============================================================================================
 STATUS         | EMAIL [PRIVACY MASK: ON]           | SESSION    | WEEKLY     | RESET TIME
===============================================================================================
 ▶ ● IN USE     | dev-lead@example.com               | 12%        | 4%         | 23:09:59 (109m)
  ╰─ Target sesi: Terminal 1 · main.py (Akun aktif untuk sesi ini)
   ○ READY      | worker-alpha@example.com           | 0%         | 0%         | 23:25:32 (124m)
===============================================================================================
[Hotkeys] (r) Rotate Best  |  (m) Toggle Mask  |  (1-2) Direct Switch  |  (q) Exit
```

---

## Configuration

Service parameters are defined in `config.json`:

```json
{
  "log_check_interval": 1.0,
  "quota_check_interval": 20.0,
  "cooldown_seconds": 30.0,
  "circuit_breaker_max_switches": 5,
  "circuit_breaker_window_seconds": 180.0,
  "rotation_strategy": "smart_quota",
  "auto_resume": true,
  "resume_delay_seconds": 2.0,
  "resume_command": "lanjutkan pengerjaan tadi",
  "target_terminal": null,
  "notifications_enabled": true,
  "notification_app_name": "Orca ADE Rotator"
}
```

### Field Definitions

| Parameter | Type | Default | Description |
|---|---|---|---|
| `log_check_interval` | float | `1.0` | Polling frequency for streaming log files (seconds) |
| `quota_check_interval` | float | `20.0` | Interval for proactive CLI quota evaluation (seconds) |
| `cooldown_seconds` | float | `30.0` | Minimum elapsed time required between consecutive rotations |
| `circuit_breaker_max_switches` | int | `5` | Maximum permitted transitions within window before trip |
| `circuit_breaker_window_seconds`| float | `180.0` | Sliding window duration for circuit breaker evaluation |
| `rotation_strategy` | string | `"smart_quota"` | `"smart_quota"` (lowest usage first) or `"round_robin"` |
| `auto_resume` | bool | `true` | Enables automatic prompt transmission to active terminal |
| `resume_delay_seconds` | float | `2.0` | Post-switch delay prior to terminal prompt injection |
| `resume_command` | string | `"lanjutkan pengerjaan tadi"` | Payload string injected into the terminal session |
| `target_terminal` | string/null | `null` | Explicit terminal handle or `null` for automated detection |
| `notifications_enabled` | bool | `true` | Dispatches desktop alerts via `notify-send` |

---

## Verification & Test Suite

The test suite exercises account selection, quota ranking, cooldown constraints, circuit breaker limits, streaming pattern detection, and terminal prioritization:

```bash
node --test test-codex.mjs test-worker.mjs test-deepseek.mjs test-mihomo-nodes.mjs test-codex-iq.mjs test-q1-pool.mjs
python3 test_rotator.py
```

Test output:
```text
Ran 8 tests in 0.006s

OK
```

### Test Coverage
- `test_quota_percentage_scale_is_already_percent`: Asserts that session and weekly quotas are treated natively as 0-100% values without redundant multiplication.
- `test_smart_quota_candidate_selection`: Validates 0% usage selection over partially consumed accounts.
- `test_all_accounts_exhausted_scenario`: Verifies correct fallback calculation and earliest reset timestamp resolution.
- `test_round_robin_selection`: Validates sequential cycling when round-robin strategy is selected.
- `test_cooldown_enforcement`: Asserts that rotation requests within the cooldown window are rejected.
- `test_circuit_breaker_trip`: Asserts that exceeding switch velocity trips the breaker and locks rotation.
- `test_rate_limit_detection`: Verifies regex pattern detection across simulated log streams.
- `test_terminal_selection_priority`: Asserts that writable Antigravity sessions take priority over generic terminals.

---

## Security & Isolation

- **Keyring Delegation:** Credentials are never cached, logged, or managed directly by this tool. Account switching relies exclusively on the `orca account select` CLI invocation delegating to system keyring stores.
- **Privacy Masking:** The `--mask` CLI flag and UI toggle replace real email addresses with deterministic dummy identifiers, ensuring safety during video capture and public demonstrations.
- **Privacy & Local Telemetry:** Token telemetry calculations strictly read local `transcript.jsonl` files on the host machine. Only token count metrics are parsed to aggregate session usage; user prompts, thoughts, transcripts, and source code are never uploaded, captured, or transmitted.
- **Unprivileged Execution:** Operates entirely within standard user permissions (`systemd --user`). Root privileges are not required.

---

## License

This project is licensed under the MIT License. See `LICENSE` for details.
