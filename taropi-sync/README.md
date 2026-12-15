# taropi-sync

把 `~/.pi/agent` 下选定的配置同步到一个独立 Git 仓库，让多台机器上的快捷键、权限和插件设置保持一致。

## 命令

```text
/sync-setting repo git@github.com:user/pi-sync.git
/sync-setting auto on
/sync-setting auto off
/sync-setting reset
/sync-setting
```

无参数时弹出选择器，可以设置仓库、切换自动同步、恢复默认规则或查看状态。`/sync-setting reset` 会把规则重置为默认的 6 项，同时保留已设置的仓库和自动同步开关。自动同步开启时，每次会话开始都会同步一次，包括启动、恢复会话、新建会话和 `/reload`。没有手动同步入口。设置仓库或开关后，下次会话开始生效。

## 配置

配置文件位于 `~/.pi/agent/taropi/sync/config.json`，遵循 `PI_CODING_AGENT_DIR`。首次保存会生成默认规则，之后可以手编：

```json
{
  "version": 1,
  "repo": "git@github.com:user/pi-sync.git",
  "autoSync": true,
  "rules": [
    { "path": "keybindings.json" },
    { "path": "permissions.json" },
    { "path": "plan.json" },
    { "path": "web-search.json" },
    { "path": "ask-user-question.json" },
    { "path": "compact-tools.json" }
  ]
}
```

默认不同步 `settings.json`、`model-aliases.json` 和 `PREAMBLE.md`；如需同步，可以手动加入规则（`settings.json` 支持 `keys` 字段做键级同步）。没有 `keys` 时同步整个文件。有 `keys` 时只同步这些 JSON 点路径；拉取时只覆盖这些字段，本地其余字段保留。路径必须是相对路径，不能包含 `..`，也不能指向 `auth.json` 或 `sessions/`。规则路径相对 `~/.pi/agent`，写进 Git 仓库时统一放在 `taropi/` 目录下。

## 仓库布局

同一个 Git 仓库可以放多个同步组件，本插件只读写 `taropi/`，不改同级目录：

```text
仓库根/
  taropi/
    keybindings.json
    permissions.json
    plan.json
    web-search.json
    ask-user-question.json
    compact-tools.json
  其他组件/
```

## 同步规则

插件记录上次同步的内容哈希，并比较本地、远程和基线：

- 只有一边相对基线变化时，同步变化的一边。
- 两边都变化，或新机器首次遇到已有远程内容时，远程优先；覆盖前把本地原文件备份到 `~/.pi/agent/taropi/sync/backups/<时间戳>/`。
- 远程仓库为空时，推送本地内容。
- 推送失败时保留旧基线，下次会话开始重试。

拉取到变化后需要执行 `/reload`，快捷键和新偏好才会在当前 Pi 进程生效。

## 安全

强烈建议使用私有仓库。`auth.json` 被禁止同步；`models.json` 和 `model-aliases.json` 不默认同步。默认规则包含 `web-search.json`，其中可能保存搜索服务的 API key，加入或修改规则前请确认仓库的访问范围。Git 凭据复用本机 ssh 或 git 配置，失败只提示警告，不阻塞 Pi 启动。
