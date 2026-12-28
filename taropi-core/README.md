# taropi-core

TaroPi 整合包，一个入口加载所有核心能力。

## 功能

| 能力 | 说明 |
|------|------|
| 🧩 全局角色文本 | 读取 `~/.pi/agent/PREAMBLE.md`：只替换 Pi 的前导角色文本，工具摘要、规则、skills 与项目上下文继续由 Pi 动态生成 |
| 📝 追加系统提示词 | Pi 原生 `APPEND_SYSTEM.md` 追加到默认提示词末尾，用于补充中文表达和工作方式规则 |
| 🤖 子会话分工 | 仅 plan 结束确认后、实施规则下发前按计划中的 `agents` 派发：用原生 fork 创建带名称的子会话并继承压缩后上下文，后台 RPC 进程运行；主会话等待全部子会话结束后做回归验证和修复，可以 `Ctrl+R` 切入实时视图（原生消息/工具组件与主输入框，默认跟随最新内容，查看时不显示 HUD）；有活跃子会话时 HUD 显示，完成自动结束进程并回收 |
| 💬 主动提问 | 内置中文 `ask_user_question`：两层嵌套 Schema 兼容 Gemini，支持单选/多选、自动“输入内容”行、`previews` 分栏 Markdown 预览、备注、折叠与 RPC 降级 |
| 🔎 一次性查证回答 | `/ask 问题` 只影响这一轮：界面只显示原始输入 `/ask 问题`，注入的查证规则进入模型上下文但不外显。要求先查证、直给结论，再按需拆解；每个例子都用 ASCII 字符图或具体数据示意说明关键变化，不用文字复述，并附可核对证据。它不是 `ask_user_question`，不改系统提示，也不进入或退出 plan |
| 📋 Plan Workflow | `/plan 任务描述` — 首参数可通过 `/dev` 等名称前缀补全 `/skill:名称`，规划和实施使用同一个 Skill； 会话级三态（idle / planning / implementing）：只读调研 → 工具内真实用户确认 → 实施；状态与正文保存在同一个 Markdown frontmatter，支持中断、恢复、自然语言退出与手动切模型 |
| 🎛️ 工具行渲染 | 内置 `pi-compact-tools`，`/compact-tools` 切换 Compact / Claude / Codex / 原生样式，`/silent` 或 `Ctrl+'` 切换静默显示；只改界面，不改工具执行或模型上下文 |
| 📦 会话归档 | `/archive` — 可带自定义标题，如 `/archive 排查xx问题`；旧内容另存为可搜索恢复的新 id 会话，当前 id、路径和名称保留，上下文清空；活动 plan 自动终止，详见 [归档说明](archive/README.md) |
| ⚡ 快速恢复 | `/fast-resume` / `Ctrl+R` — 打开当前项目会话树，`Tab` 切全部项目，`Enter` 恢复；搜标题、项目路径和会话 ID，搜正文仍用 `/resume`。只在打开或切换范围时更新索引 |
| 🥈 模型别名 | `/model-alias` — 管理 Au / Ag / Cu 三档绑定；Ag 与全局默认模型双向联动，启动或恢复时不对齐，不切换当前会话模型 |
| 🗜 自动压缩 | `/auto-compact` — 按 every / idle / cron 策略定时压缩，压缩请求交给铜牌模型；`/auto-compact-cron` 查看或移除离线扫描任务，会话关闭后仍能到点压缩 |
| 🔒 权限管控 | 敏感文件保护、cwd 外写入二次确认、禁止 `rm` 命令 |
| 🌐 网络访问 | 网页搜索（Brave/Exa/OpenAI）、URL 正文抓取、GitHub 仓库/文件、图片、本地 PDF 文本提取 |
| 🖥️ HUD 状态面板 | 常驻显示 Git、模型/上下文/Token 用量，会话时长紧跟命中率，不显示对话轮数；以及本机已加载 HUD 的交互会话目录状态。idle 表示等待用户，working 表示模型、工具或自动处理执行中。auto-compact 子版块先显示上次压缩时间（当天 `HH:mm`，其他日期 `MM-DD HH:mm`）和当前分支压缩次数，策略放在后面；没有启用策略但有压缩记录时仍显示。外部包可通过 `taropi-hud` 注册带刷新能力的文本子版块，`/hud-fresh` 并发刷新全部子版块 |

## 开发校验

```bash
make test
```

`make test` 使用 Vitest 运行 `taropi-core` 单元测试，并在 `coverage/` 生成 text、HTML 与 LCOV 覆盖率报告。

## 安装

在 `~/.pi/agent/settings.json` 的 `packages` 里加一行：

```json
{
  "packages": [
    "/path/to/TaroPi"
  ]
}
```

## 配置

### 快速恢复（fast-resume）

Pi 1.10 默认把 `Ctrl+R` 用于原生选择器的重命名。将 `~/.pi/agent/keybindings.json` 的 `"app.session.rename"` 设为 `[]`，再重启或 `/reload`，可消除冲突提示。当前会话仍可用 `/name` 改名。

快速选择器只读会话记录，把派生索引保存在 Pi 配置目录下的 `taropi/fast-resume/index.json`，不在聊天期间监听或刷新。索引缺失或损坏会按需重建。

### 全局角色文本（PREAMBLE.md）

`taropi-core` 在扩展初始化和 `session_start` 时读取 `getAgentDir()/PREAMBLE.md`，默认即 `~/.pi/agent/PREAMBLE.md`，并遵循 `PI_CODING_AGENT_DIR`。文件由用户自己创建和维护，仓库不提供模板；缺失、空白或无法读取时保持 Pi 默认角色文本。普通请求只使用已加载的缓存，修改后重启 Pi 或执行 `/reload` 生效。

```bash
mkdir -p ~/.pi/agent
$EDITOR ~/.pi/agent/PREAMBLE.md
```

该文件是 TaroPi 的扩展约定，不是 Pi 原生 SYSTEM 机制。它仅在请求阶段替换结构化 `preamble` 区块，不改变工具定义、工具可用性、工具摘要、规则、Pi 文档指引、skills、项目上下文、当前工作目录或 `APPEND_SYSTEM.md`。

Pi 原生 `SYSTEM.md`、`--system-prompt` 或其他扩展的强制完整提示词优先；发生冲突时，本模块跳过替换并给出一次提示。删除或移走 PREAMBLE 后 `/reload`，即可恢复 Pi 默认角色：

```bash
mv ~/.pi/agent/PREAMBLE.md ~/.pi/agent/PREAMBLE.md.backup
```

未配置 PREAMBLE 时，Pi 的默认前导角色文本为：

```text
You are an expert coding assistant operating inside pi, a coding agent harness. You help users by reading files, executing commands, editing code, and writing new files.
```

其后的工具摘要、规则、文档指引、skills、项目上下文和当前工作目录均由 Pi 在运行时动态生成。

### 模型别名与默认模型

`/model-alias` 打开三档别名设置页；`/model-alias Ag` 查看银牌绑定，也可直接绑定：

```text
/model-alias Ag magpie/cursor/grok-4.7@500k
```

参数按第一个 `/` 拆分为 provider 与 model-id，model-id 本身可以包含 `/`。绑定必须匹配当前可用模型；别名保存在 `getAgentDir()/model-aliases.json`，遵循 `PI_CODING_AGENT_DIR`。

**Ag ↔ 全局默认模型联动：**

- 通过参数或 TUI 修改 Ag 后，同步写入全局 `settings.json` 的 `defaultProvider` / `defaultModel`，不修改其他字段；保存成功后自动 reload，让当前进程的 `/model` 默认标记立即更新。即使配置文件已经一致，显式绑定 Ag 也会重载，以刷新可能过期的内存配置。Au、Cu 不参与联动，也不触发 reload。
- 在 `/model` 中按 `Ctrl+S` 保存默认模型后，Ag 跟随；只临时切换当前模型（包括 plan 切换）不会改 Ag。检查在模型选择事件、下一次输入及 `/model-alias` 执行前进行。
- 对当前模型按 `Ctrl+S` 不会触发模型选择事件，Ag 会在下一次输入或执行 `/model-alias` 时跟随。运行期间手动修改全局默认模型也在这些检查点生效，不后台监听文件。
- 启动、恢复或 `/reload` 时只记录默认模型基线，即使 Ag 与默认模型不同也不自动对齐。未设置或移除默认模型不清除 Ag。
- 联动不主动切换当前会话模型，不清空或重写已有对话。Ag 绑定后的自动 reload 会重新加载扩展、skills、提示词、工具及配置；若这些资源有变化，下一次请求的提示词/工具缓存前缀可能失效，并可能触发其他扩展的启动逻辑。新会话读取更新后的默认模型。
- 项目级 `.pi/settings.json` 的默认模型覆盖不参与联动，实际启动模型仍遵循 Pi 的项目配置优先规则。手动编辑 Ag 文件不触发反向同步，需要通过 `/model-alias` 绑定。
- 配置读取或写入失败会明确提示，损坏的默认配置不会被覆盖，也不会触发自动 reload。若 Ag 已绑定但默认模型同步失败，修复配置后重新执行绑定即可重试。重载前只提示“默认配置已保存，正在重新加载”，不提前宣称运行时已同步；重载失败由 Pi 报错，可手动 `/reload` 重试。

### 自动压缩与离线压缩

`/auto-compact` 打开策略面板，支持三种策略：`every`（每隔固定时长）、`idle`（闲置固定时长后）、`cron`（5 段表达式）；`/auto-compact status` 查看、`/auto-compact clear` 清空。策略随会话记录保存在当前分支上，压缩请求统一交给铜牌模型（Cu），未配置时回退到会话模型。摘要正文固定要求使用简体中文，英文标题结构、代码、命令、路径与专有名词保持原文，避免英文摘要长期留在上下文里带偏后续对话语言。

保存或恢复启用策略时会同步全局注册表，并幂等安装每分钟执行的系统 crontab（行尾标记 `# taropi:auto-compact-scanner`）。`idle` 在一轮对话结束时记录 `nextAt = 结束时间 + 闲置间隔`；聚焦、重开和 `/reload` 不重置倒计时。重开时未到期就继续等剩余时间，已到期就等 Pi 空闲后补压一次；成功后清空本轮倒计时。`/clone` 只继承规则，新会话从下一轮对话结束开始计时。

| 项 | 位置 |
|------|------|
| 注册表 | `~/.pi/agent/taropi/auto-compact/sessions/<sessionId>.json` |
| 会话心跳 | `~/.pi/agent/taropi/auto-compact/liveness/<sessionId>.json` |
| 扫描锁 | `~/.pi/agent/taropi/auto-compact/scanner.lock` |
| 扫描日志 | `~/.pi/agent/taropi/auto-compact/scanner.log` |

扫描器（`auto-compact/scanner.ts`）纯规则判断，不调用大模型：清理失效条目 → 挑出到期且没有活动心跳的会话 → 以会话目录拉起 `pi --session <id> --mode rpc`，发送 `{"type":"compact"}`。RPC 子进程优先使用扫描器的 Node，避免在 cron 的精简 `PATH` 下落到过旧的系统版本。心跳只用于判断归属：会话在线由 Pi 处理，关闭后由 cron 接手。扫描器先占用会话，再确认它仍离线且到期，等 RPC 退出后释放；如果离线压缩已接手，重开会提示稍后重试，避免继续使用压缩前读入的历史。

离线压缩失败或超时后，从失败所在整分钟起按 1、2、4…分钟退避，最多 60 分钟；实际重试取规则到期时间与退避结束时间中较晚的一个。压缩完成、无内容可压、重开会话、新对话或保存策略时清除失败记录。`/auto-compact-cron status` 显示到期状态、连续失败次数、最近原因与重试时间；`/auto-compact-cron remove` 移除任务（不自动卸载）。扫描日志在每轮开始时检查，超过 5 MiB 则轮转，保留一份 `scanner.log.1`。

升级后已打开的旧 Pi 窗口需要重开或 `/reload` 才会写入新位置的心跳。用 `--no-extensions` 打开的会话没有心跳，极端情况下可能与扫描器并发压缩同一个会话；`every` 离线触发按“当前时间 + 间隔”推进，不补错过的历史次数。

### 权限管控（可选）

未提供配置文件时使用内置默认规则（仅在内存中，不自动创建文件）。如需自定义，创建或编辑 `~/.pi/agent/permissions.json`：

```json
{
  "externalWriteConfirm": true,
  "deny": [
    "**/.env",
    "**/.ssh/**",
    { "tool": "bash", "pattern": "rm *", "reason": "请用 mv <file> .trash/ 替代" }
  ]
}
```

已有文件是权限设置的唯一来源：不合并默认规则，不补回已删除的字段或规则，也不写回文件。缺省 `externalWriteConfirm` 为 `false`，缺省 `deny` 为 `[]`；使用 `{}` 可关闭所有权限限制。配置格式错误时明确报错，不覆盖原文件。修改后执行 `/reload` 或重启生效。

### Plan 工作流（可选）

只有 `/plan` 可以进入计划流程；模型通过固定 `plan` 工具的 status/submit/complete/exit 流转。规划默认 Au，禁止 edit/write；确认后先 compact 再切 Ag 实施，退出后保持当前模型。工具声明和系统提示不随阶段变化，规则仅在流转时以不显示的自定义消息发送一次，不进上箭头输入历史。

状态与正文一起写入 `.pi/taropi/plans/` 的 Markdown frontmatter，不另建状态 JSON，也不写会话 custom 条目。中断或恢复后保持阶段，等下一次输入继续；complete/exit 明确结束。旧计划文件不迁移。

用户配置为 `getAgentDir()/plan.json`（默认 `~/.pi/agent/plan.json`），支持 planning/implementing/idle 各自的 model、blockedTools、prompt 覆盖；model=null 可关闭自动切换。详见 [Plan 工作流说明](plan/README.md)。

### 工具行渲染（pi-compact-tools）

core 入口直接注册 npm 依赖 `pi-compact-tools`，无需再单独安装其 Pi 扩展。默认 Compact 样式；`/compact-tools claude`、`/compact-tools codex` 或 `/compact-tools off` 可即时切换，`/compact-tools status` 查看生效设置。`/silent` 或 `Ctrl+'` 只隐藏显示，原记录和模型上下文不变；静默时也会隐藏部分错误／状态通知，需要排查时用 `/silent off`。

用 `pi --tools +codemode` 启用 Pi 内置的 `codemode` 后，脚本完成时会在三种样式下显示子调用计数（如 `read 3 · bash 1`），不改脚本执行和输出。

沿用上游配置：全局 `~/.pi/agent/compact-tools.json`（遵循 `PI_CODING_AGENT_DIR`）和可信项目 `.pi/compact-tools.json`，不创建 TaroPi 专用配置、不自动切主题。若想保留某个工具原有渲染，可配置 `custom_tools.exclude`。这里只整合扩展，未额外暴露上游 `github-dark-pro` 主题资源。

如果曾独立安装 `pi-compact-tools`，请在 `pi config` 中关闭那份扩展，避免重复注册命令、快捷键和渲染器。详见 [上游使用说明](https://github.com/nedleeds/pi-compact-tools)。

### 网络访问（`web-access/`）

提供四个工具：`web_search`、`fetch_content`、`get_search_content`、`source_check`。搜索源覆盖 Brave、Exa、OpenAI；抓取覆盖网页正文、GitHub 仓库/文件、图片和本地 PDF 文本解析。

**无需 API Key 即可使用**：Exa 未配置 Key 时用官方 TypeScript MCP 客户端直连 Exa 托管服务，不需要额外命令或 Pi MCP 配置。

如需接入其他搜索提供商，编辑 `~/.pi/agent/web-search.json`：

```json
{
  "provider": "brave",
  "workflow": "none"
}
```

#### 搜索提供商

| 提供商 | 配置字段 | 环境变量 | 申请链接 |
|--------|---------|---------|---------|
| Brave Search | `braveApiKey` | `BRAVE_API_KEY` | https://brave.com/search/api/ |
| Exa | `exaApiKey` | `EXA_API_KEY` | https://exa.ai |
| OpenAI | `openaiApiKey`（或 Pi 的 OpenAI/Codex 登录） | `OPENAI_API_KEY` | https://platform.openai.com/api-keys |

`provider` 可选值：`auto`（默认，Exa 优先，Codex 会话下 OpenAI 优先）/ `brave` / `exa` / `openai` / 数组（同时查询多个来源）

`workflow` 可选值：`none`（默认）/ `auto-summary`（使用当前 Pi 模型生成摘要）

#### 完整示例配置（`~/.pi/agent/web-search.json`）

```json
{
  "provider": "auto",
  "workflow": "none",

  "braveApiKey": "BSA_...",
  "exaApiKey": "exa-...",
  "openaiApiKey": "sk-...",

  "summaryModel": "anthropic/claude-haiku-4-5",

  "fetch": {
    "defaultMode": "readable",
    "allowedModes": ["readable", "raw", "answer"]
  },

  "githubClone": {
    "enabled": true,
    "maxRepoSizeMB": 350,
    "clonePath": "/tmp/pi-taropi-github-repos"
  },

  "pdf": {
    "enabled": true,
    "maxSizeMB": 20,
    "maxPages": 100
  },

  "authFetch": {
    "work": { "hosts": ["intranet.example.com"], "cache": "session" }
  },
  "allowBrowserCookies": false,

  "ssrf": {
    "allowRanges": [],
    "trustEnvProxy": false
  }
}
```

`authFetch` 登录态抓取默认关闭：仅在 `allowBrowserCookies: true` 且显式声明 host 白名单的 profile 时，`fetch_content` 的 `auth` 参数才能读取本机浏览器 Cookie，且不允许跨源重定向。

## 子会话分工（有限度 Sub-agents）

子会话只在 **plan 已获用户确认、压缩完成后、实施规则下发前** 一次性派发，不在实施途中由模型随时调用。模型只有在出现明显分工（多个长耗时且可并行任务、多个工作目录 / worktree，或用户明确要求）时才会在 `plan submit` 里填写 `agents`；默认不派发，最多 4 个。`cwd` 可省略，默认主会话目录，多个子会话可以共用同一目录并写文件，不必硬拆目录：共用时每项 `task` 写明负责的文件或模块及不能碰的范围，彼此不得重叠；填写 `agents` 时全部实现步骤都分给子会话，主会话只负责最终回归验证和修复；确实会改同一批文件时才用独立 `cwd` 或配合 `branch` 新建 worktree（填 `branch` 时 `cwd` 不能是主会话目录，同一目录不能配不同 `branch`）。分工随计划一起确认，并写入计划正文末尾的 `### 子会话分工` 与 frontmatter；与主会话同目录的分工在正文只写名称与任务，确认框只列名称（带分支的显示分支名）。

- 每个子会话用 `SessionManager.forkFrom()` 从压缩后的主会话原生 fork，创建即写入会话名并挂在主会话 `parentSession` 下；首条消息包含已确认计划、子任务和目录边界。
- 子会话由后台 `pi --mode rpc --session <文件>` 进程运行；子会话不能再派生子会话。有子会话在跑时，实施规则只追加到主会话、不触发回复，主会话空闲等待。等待期间可以问答和读取，但 `edit`/`write` 会被拦截；`bash` 不拦截。
- 每个子会话结束时结果立即写入主会话。还有子会话在跑时不触发回复；最后一个结束（完成、失败或中止）才触发主会话开始回归验证。全部派发失败时没有可等待的子会话，主会话立即接手实施。
- 回归时核对各结果和实际 diff，并运行整体测试、类型检查或构建。发现问题，或有失败、中止、派发失败的部分，由主会话修复或补完，重新验证后再 `plan complete`。仍有运行中的子会话时 `plan complete` 会拒绝，`plan exit` 会先停止全部子会话。
- 退出 Pi 会中断仍运行的子会话，但保留会话文件；恢复主会话不会自动重跑已派发的子会话。输入任意内容后，由主会话核对已有改动、补完并回归验证。

### Ctrl+R 与会话切换

有子会话时，主会话忙碌也允许按 `Ctrl+R` 打开选择器；子会话文件会并入“当前项目”列表。选中由管理器持有的子会话会打开全屏实时视图，而不是替换主会话的 `switchSession`：

实时视图用 Pi 原生组件搭建：`ScrollView` 管理滚动，消息与工具行使用与主界面相同的 `UserMessageComponent` / `AssistantMessageComponent` / `ToolExecutionComponent` 等组件，输入框是与主界面同款的 `CustomEditor`。进入后默认跟随最新内容，向上翻页或滚轮会暂停跟随并在聊天区底部显示 `↓ 跳到最新 · Ctrl+F`，滚到底自动恢复。输入框上边框显示 `── 名称 · 状态 · 耗时 ── Esc 返回 · Ctrl+R 切换 ──`，窄终端先去掉按键提示再截短名称；子会话视图不显示 HUD。

| 位置 | 按键 | 操作 |
|------|------|------|
| 选择器 | `Enter` | 子会话打开实时视图；普通会话仍按原规则空闲切换 |
| 实时视图 | `PageUp` / `PageDown`、`Ctrl+Home` / `Ctrl+End`（及 `tui.altScreen.*` 自定义键）、滚轮 | 滚动聊天区；向上滚动暂停跟随，滚到底恢复 |
| 实时视图 | `Ctrl+F` | 回到底部并恢复跟随 |
| 实时视图 | `↑` / `↓`、左右移动、`Home` / `End` 等 | 与主输入框一样编辑光标和翻历史，不再滚动聊天区 |
| 实时视图 | `Enter` | 运行中发送为 `steer`；已结束则重新拉起同一会话继续对话 |
| 实时视图 | `Ctrl+C` | 运行中中止该子会话；已结束则清空输入 |
| 实时视图 | `Ctrl+O` / `Ctrl+T` | 只切换当前子会话视图的工具展开 / 思考显示，不写入设置 |
| 实时视图 | `Ctrl+R` | 返回选择器继续切换 |
| 实时视图 | `Escape` | 回到主会话 |

子会话需要用户确认的 `select` / `confirm` / `input` / `editor` 请求会串行转到当前主界面，标题带 `[子会话 名称]`；确认框弹出时实时视图隐藏让位，关闭后自动恢复草稿和滚动位置。

实时视图复用 TaroPi 注册的工具渲染器、Markdown 转换器和自定义消息渲染器，并读取设置中的思考显示、`outputPad`、编辑器边距、图片和链接选项；每次进入读取子会话当前的思考等级作为输入框边框色。识别到被扩展（如 compact-tools 分组）包装的主聊天区渲染函数时借用它，识别不到时按普通容器逐行渲染。不提供 `/` 命令补全、图片粘贴、外部编辑器、模型切换和 Mermaid 图渲染；子会话视图中没有原生滚动条，内置搜索只覆盖主会话。运行中的工具圆点动画与 `Ctrl+T` 分段状态仍跟随主会话，运行状态以输入框上边框为准；中途进入时正在生成的消息可能先只显示后半段，完成后会补全。

### HUD

`sub-agents` 子版块只在活跃子会话数量大于 0 时显示，始终为单行横向布局：`SubAgent: 豪放派-1m2s | 婉约派-1m2s`，最多列出全部 4 个子会话的名称与紧凑耗时（`13s`、`1m2s`、`1h2m`），等待确认的子会话以粉色显示并带 `(待确认)` 后缀；超宽时按显示宽度均匀截短名称并保留耗时。活跃期间每秒重绘让耗时滚动，全部完成或结束后返回空行并从 HUD 消失。

## 文件结构

```
TaroPi/
├── taropi-core/
│   ├── index.ts          # 入口：统一注册所有模块
│   ├── ask/              # /ask：界面显示原始输入，注入查证提示词，不改系统提示或 plan 状态
│   ├── command-prompt/    # 指令注入消息：display:true 自定义消息，ui 只渲染原始输入/状态
│   ├── ask-user-question/ # 内置中文 ask_user_question 扩展（两层 Schema + TUI 分栏预览 + RPC 降级）
│   ├── sub-agents/       # 计划后有限度子会话：原生 fork、RPC 监督、实时视图（view/editor/transcript/render-registry）与 HUD 版块
│   ├── plan/             # /plan 三态、Markdown 检查点、工具流转与用户确认
│   ├── preamble/         # 全局 PREAMBLE.md 角色替换与配置读取
│   ├── permissions/      # 权限管控
│   ├── web-access/       # 网络访问：web_search / fetch_content / get_search_content / source_check
│   │   └── searchimpl/   # 搜索来源适配器（Brave / Exa / OpenAI），新增来源在此追加实现
│   ├── hud-adapt.ts      # core 内部模块接入 HUD 的统一适配层
│   └── ...
├── taropi-hud/            # 可独立安装的 HUD 宿主、协议与外部开发 API
├── taropi-plain/         # 纯文本资源：agents / skills
    ├── agents/           # 旧 subagent 定义（当前计划后子会话不依赖这些文件）
    └── skills/           # 可发现的 skill（SKILL.md）
```

### 新增 skill

新建 `../taropi-plain/skills/name/SKILL.md`（frontmatter 含 name / description），无需改 package.json，/reload 即可生效。

已有 skill：`diagram-drawio`（用 Pi 原生 `codemode` 调 drawio MCP 画图并导出）。首次使用运行 `../taropi-plain/skills/diagram-drawio/scripts/setup.sh`，可加 `--dry-run` 预览变更。脚本补全 Pi 用户级 `mcp.json`、创建数据目录，并安装无头浏览器（`--no-browser` 可跳过）；配置变更后执行 `/reload`。预览用 `preview.sh start|stop|status` 管理。

## 依赖

- `@earendil-works/pi-coding-agent` (peer)
- `typebox` (peer)
- `@mozilla/readability`、`linkedom`、`turndown`、`undici`、`unpdf` (bundled，`web-access/` 网页正文提取、代理转发与本地 PDF 解析所需，随 `npm install` 自动安装)
