# TaroPi

## 项目介绍

TaroPi 是基于 [pi coding agent](https://pi.dev) 的 TypeScript 扩展集合（Monorepo）。

- `taropi-core/`：核心整合包，统一注册 sub-agent、计划流程、定时循环、权限管控、网络访问、HUD 和模型别名等能力。
- `recommend/`：Pi 的推荐配置示例；`resource/`：项目资源文件。

根目录 `package.json` 管理 workspace 和 Pi 扩展入口。各扩展的 `index.ts` 负责注册模块，模块目录内按界面、状态、类型和持久化职责拆分。

## 依赖关系与升级

- 当前 `PATH` 中 `pi --version` 的结果是本项目 Pi API 的版本基准。根目录的 `@earendil-works/pi-coding-agent` 开发依赖必须与本机 Pi 版本一致，类型检查、开发和实际运行使用同一套 API。
- `@earendil-works/pi-coding-agent` 统一提供匹配版本的 `@earendil-works/pi-ai`、`@earendil-works/pi-agent-core` 和 `@earendil-works/pi-tui`。各 workspace 将这些 Pi 包和 `typebox` 声明为 `peerDependencies`，由 Pi 运行时提供；不要在 workspace 内安装另一套不一致版本。
- `@juicesharp/rpiv-ask-user-question` 是 `taropi-core` 直接导入的运行时依赖；`web-access/` 网络访问模块直接依赖 `@mozilla/readability`、`linkedom`、`turndown`、`undici`、`unpdf`。根包负责整仓安装，`taropi-core/package.json` 同时声明这些依赖以支持独立安装。直接依赖及其实际使用到的 peer dependency 必须完整进入 `package-lock.json`。
- 优先使用 npm 正式版本和 semver 范围管理第三方依赖。Git 依赖只用于 npm 尚未发布所需能力的情况，并由 `package-lock.json` 固定 commit。
- `package.json` 相当于依赖声明，`package-lock.json` 相当于完整依赖锁；两者必须一起提交。使用 `npm ci` 按锁文件完整恢复依赖，依赖源码或声明文件保留在 `node_modules` 中供 TypeScript 和编辑器跳转。
- 依赖升级前先运行 `pi --version`、`npm outdated --workspaces` 和 `npx npm-check-updates --workspaces --root`。升级根包及所有 workspace 后执行 `npm install`、`npm dedupe`、`npm run typecheck` 和 `npm test`。
- `npm update` 只处理现有 semver 范围内的版本；跨范围升级使用 `npx npm-check-updates -u --workspaces --root`，再重新安装和校验。自动升级使用 Renovate 或 Dependabot 创建 PR，不直接修改主分支。
- 不通过排除 `node_modules`、放宽类型或忽略错误来掩盖依赖兼容问题。依赖直接发布 `.ts` 源码时，其类型错误属于项目完整类型检查的一部分；应升级、补齐 peer dependency、选择兼容版本或修复上游。

## 代码风格

- 文件代码块风格： 引入块 -> 常量块 -> 导出函数块（主逻辑 -> 其余导出逻辑) -> 本地功能函数
- 项目文件风格: 插件根目录index负责功能注册， 功能目录index负责主逻辑， 功能目录复杂处理逻辑单独建文件处理, 迭代过程中允许修改已有的代码风格问题， 确保项目代码简洁。
- 使用 TypeScript，保持 `tsconfig.json` 的严格类型检查；避免 `any`，为配置、事件和持久化数据定义明确类型。
- 使用 ESM：第三方类型以 `import type` 导入；Node 内置模块使用 `node:` 前缀；本地模块的导入后缀遵循相邻文件现有写法。
- 一个模块只承担单一职责：扩展入口负责注册，纯函数、存储、类型和 UI 分别放在对应文件中。
- 函数保持短小，按功能拆分子函数，先处理异常和边界条件并尽早返回；文件读写失败需要有安全的降级行为。
- 注释使用简体中文，说明当前用途或必要的约束；导出的函数使用 `// 函数名 功能说明` 注释。
- 修改后执行 `npm run typecheck` 验证类型检查。

## 有状态 harness 与提示词缓存（强制）

背景：`.pi/important/2026-10-15-plan-cache-miss-incident.md`。

- 任何有状态的 harness（工作流、模式切换、循环、审批等）都必须把状态存到 `.pi/taropi` 下模块自有的文件中，默认路径为 `.pi/taropi/<模块>/<sessionId>.json`；也允许与业务正文合并，例如 plan Markdown 的 frontmatter。不得通过 `pi.appendEntry`、`pi.sendMessage` 或边界事件写入会话记录来存状态。
- 状态文件由模块自己读写：带 sessionId 和 schema 版本号，原子写入，缺失或损坏时降级为空闲；结束时清理活动状态，也可标记 completed/exited 保留非活动历史。
- 不得改写每次请求的上下文：不在 `context`、`context_with_system`、`before_provider_request` 中插入、删除或修改历史消息，也不用 `turn_end`、`before_agent_start` 反复追加状态提示。模型需要知道的状态，通过工具结果或用户触发的一次性消息传递。
- 不得在会话中途自动切换工具列表、系统提示或模型。需要限制工具时，在 `tool_call` 里拦截。
- 确实需要违反以上规则时，先说明会导致的缓存失效范围，经用户确认后再做。
- 涉及上下文的扩展必须有真实 `AgentSession` 回归测试，断言连续请求只在末尾追加。发布前用真实请求确认 cacheRead 逐轮增长；单测通过不等于缓存正常。

## 测试规范

- 使用 Vitest，测试文件与源码相邻，文件名统一为 `*.test.ts`。
- 纯函数、状态转换和文件命名必须覆盖正常输入、边界输入和失败降级。
- 文件系统测试使用临时目录；外部命令、网络调用和 Pi API 使用 mock，不访问真实用户配置、crontab 或网络服务。
- 模块级状态在每个测试后清理，测试可重复独立运行。
- `make test` 生成本地覆盖率报告，报告目录为 `coverage/`；发布流程保持独立。
- 在完成一次变更之后, 输出一条能临时加载新包, 让我体验效果的pi agent启动语句。
