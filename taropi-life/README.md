# taropi-life

生活向的 pi skill。作为 TaroPi workspace 的一部分，随 TaroPi 这个 package 一起注册和更新，不单独安装。

## skills

- `auto-sign`：工作中心。在已连接 ADB 的安卓设备上完成清单里的每日签到。使用前需用户自行完成 ADB 连接。用 `/skill:auto-sign` 调用：不带参数时执行全部任务；`/skill:auto-sign 原神` 或 `/skill:auto-sign 夸克` 只执行一项。仅当用户执行 `/skill:auto-sign`，或明确要求原神、夸克等签到时使用。
