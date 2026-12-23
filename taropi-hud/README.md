# taropi-hud

`taropi-hud` 提供常驻 HUD 宿主、基础状态看板和面向 Pi 扩展的子版块 API。`taropi-core` 默认集成该包；也可以将本包单独添加至 Pi 的 `packages`。

## 默认 HUD

基础区域包含三条逻辑行：会话目录、Git、模型、上下文、Token 用量、命中率和紧随其后的会话时长，以及 `idle agent:`、`working agent:` 两组本机交互会话目录。不显示对话轮数。目录会先按完整路径在每组内去重，再使用 Fish 风格缩写；同一路径可同时出现在两组。空组显示 `—`，终端较窄时由 TUI 自动折行显示全部目录。

上下文优先使用模型返回的真实用量。压缩后或其他场景尚未带回 token 时，HUD 会按当前会话投影估算，并用 `~` 标注（例如 `~10.1%`、`Σ ~50.3k`）；一旦收到真实用量即恢复精确显示。投影也不可用时显示 `?` 和 `Σ ?`，不再把未知用量显示成 `0.0%` / `Σ 0`。恢复会话或切换分支时，缓存命中率会按已有会话条目重新累计。

会话加载本版 HUD 后会在当前用户的运行时目录内上报最小状态（进程、会话标识、目录、状态、心跳），不会读取会话正文。普通输入框和确认/问答等待属于 idle，模型、工具、重试和压缩执行属于 working。异常退出记录会由进程存活检测和 15 秒心跳过期清理；其他终端状态变化最多约 1 秒后显示。

## 开发子版块

外部扩展在入口中创建客户端并注册同时具有 `refresh`、`render` 的版块。HUD 在版块注册且会话可用后执行一次首次刷新；之后的自动刷新由外部扩展自行调度。

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHudClient } from "taropi-hud/api";
import type { HudPanelState } from "taropi-hud/protocol";
import type { HudTheme } from "taropi-hud/theme";

export default function registerBalanceHud(pi: ExtensionAPI): void {
  const hud = createHudClient(pi);
  const balance = hud.register({
    key: "example-balance",
    timeoutMs: 5_000,
    async refresh({ signal }) {
      const response = await fetch("https://example.invalid/balance", { signal });
      return (await response.json()) as { amount: string };
    },
    render(state: HudPanelState<{ amount: string }>, theme: HudTheme): string[] {
      if (!state.value) return [theme.dim(state.status === "error" ? `余额不可用：${state.error}` : "余额加载中")];
      return [`${theme.c("●", theme.GREEN)} 余额 ${theme.c(state.value.amount, theme.FG)}`];
    },
  });

  pi.on("turn_end", async () => {
    try {
      await balance.refresh();
    } catch {
      // HUD 保留最近一次成功内容并展示异常状态。
    }
  });
}
```

- `refresh` 接收会话上下文、刷新原因和 `AbortSignal`，必须返回可渲染的数据快照。
- `render` 必须同步返回 ANSI 文本行；空数组表示暂不显示。
- `timeoutMs` 默认为 10 秒。失败时 HUD 保留上一次成功数据；首次失败显示错误状态。
- `handle.refresh()` 只刷新该版块；`hud.refreshAll()` 刷新所有版块；`handle.render()` 和 `hud.render()` 只重绘，不拉取数据。
- `/hud-fresh` 总是并发刷新当前全部版块，等待完成或超时后统一重绘并汇总失败项目。
- 调用 `handle.unregister()` 可移除版块。会话切换和 `/reload` 时，旧客户端的待回执刷新会结束而不报错，旧句柄不再发事件；新扩展实例应重新注册版块。
