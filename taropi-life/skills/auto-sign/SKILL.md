---
name: auto-sign
description: 在已连接 ADB 的安卓设备上按任务清单串行完成每日签到。仅当用户执行 /skill:auto-sign，或明确要求原神、夸克等签到时使用，其他情况不要加载。
---

# 自动签到工作中心

在已经连上 ADB 的安卓设备上，按下面的任务清单串行完成每日签到。连接由用户或上下文里的设备说明事先处理，这里不写怎么配对。

用 `/skill:auto-sign` 调用。后面没有文字，或文字是“全部任务”，就按清单顺序全部执行。后面有任务名或别名时，只执行匹配项。名称不匹配时，列出可用任务并停止，不要操作设备。

每个任务的具体步骤在对应的 `tasks/` 文件里。先读本文件，再读当前任务的步骤文件。

## 任务清单

| 任务名 | 别名 | 包名 | 步骤文件 |
| --- | --- | --- | --- |
| 原神 | genshin、米游社 | `com.mihoyo.hyperion` | `tasks/genshin.md` |
| 夸克 | quark、夸克网盘 | `com.quark.clouddrive` | `tasks/quark.md` |

新增任务：加一个 `tasks/<名称>.md`，再在上表加一行。不要把具体 App 的页面步骤写进本文件。

## 执行规则

1. 解析任务。`/skill:auto-sign` 后面没有文字、文字是 `全部任务`，或用户没有指定任务时，按清单从上到下执行。后面的文字能匹配任务名或别名时，只做这一项。匹配不到就列出任务名和别名，然后停止。
2. 选设备、唤醒解锁，并记下当前 `screen_off_timeout`。
3. 按选中的任务一个一个做。每个任务开始前读它的步骤文件。
4. 单个任务失败后，强制关闭它的 App，继续下一个。设备彻底断开，或需要密码解锁时，停止后续任务，把它们标为未执行。
5. 全部结束后收尾：关掉本次打开过的 App，把屏幕超时改回原值，再息屏。设备已断开时，说明未能收尾。
6. 汇报时每个任务一行：签到成功、今天已签、失败，或未执行。失败要写清停在哪一步、试过什么。

只做每日签到。不补签、不看广告、不抽奖、不开会员、不付款、不参加其他活动。

## 选设备

`adb devices -l` 里状态为 `device` 的那一台就是目标，`$S` 是它的序列号。多台时用上下文里指定的那一台。没有 `device`（包括没有设备或状态是 `unauthorized`）时，可以结合上下文里的连接信息自行排查或重连。排查无果就退出并告诉用户，不要猜设备、扫端口或重新配对。

```bash
adb devices -l
```

确认当前任务的 App 已安装：

```bash
adb -s "$S" shell pm path <包名>
```

## 唤醒和解锁

先看屏幕和锁屏：

```bash
adb -s "$S" shell dumpsys power | grep -E 'mWakefulness=|Display Power: state='
adb -s "$S" shell dumpsys window | grep -E 'mDreamingLockscreen=|mShowingLockscreen=|mCurrentFocus='
adb -s "$S" shell settings get system screen_off_timeout
```

把读到的 `screen_off_timeout` 记下来。需要连续操作时，可以临时改成 `600000`，收尾前必须改回这个原值，不要写死一个数。如果读到的原值本来就是 `600000`，保持即可，不要把它当成上次没收尾。

`mWakefulness` 不是 `Awake`、屏幕不是亮的、锁屏标记为 `true`，或当前焦点还在 `Keyguard` / `NotificationShade`，就先唤醒再上滑解锁。已经解锁就跳过。

```bash
adb -s "$S" shell input keyevent KEYCODE_WAKEUP
adb -s "$S" shell wm size
```

`wm size` 里的 Physical size 是 `宽x高`。从屏幕底部往上滑：横坐标取宽的一半，起点纵坐标约为高的 90%，终点约为高的 30%，时长 300ms。例如 1200x2000：

```bash
adb -s "$S" shell input swipe 600 1800 600 600 300
```

滑完再查一次。锁屏标记仍是 `true`，或焦点还在密码、图案界面，停下来让用户自己解开，不要猜密码，也不要继续签到。

## 截图和原生操作

每步都按“看当前页面 → 操作一次 → 核对结果”进行。以页面内容为准，坐标只作参考。

```bash
adb -s "$S" exec-out screencap -p > /tmp/screen.png
adb -s "$S" shell input tap X Y
adb -s "$S" shell input swipe X1 Y1 X2 Y2 300
adb -s "$S" shell input keyevent KEYCODE_BACK
```

看图确定坐标后再点。文字节点往往比可点区域窄，不要只凭文字矩形的中心下手。信息流把顶部入口滚出去时，从上往下快速滑，把页面拉回顶部，再截图。例如 1200x2000：

```bash
adb -s "$S" shell input swipe 600 500 600 1700 200
```

原生界面可以用 `uiautomator dump` 辅助定位。内嵌网页常常读不到正文，这时以截图为准。

## 点击服务

`local.h5tap` 用于原生 `input tap` 点不进去的内嵌网页。任务步骤写明从哪一页开始使用。没装过就跑一次本 skill 目录的 `h5tap/build.sh`：

```bash
bash <skill目录>/h5tap/build.sh "$S"
```

脚本会编译、安装 `local.h5tap` 并打开无障碍服务。已安装但服务被关掉时，重新打开，不要重装：

```bash
adb -s "$S" shell pm path local.h5tap
adb -s "$S" shell settings get secure enabled_accessibility_services
adb -s "$S" shell settings put secure enabled_accessibility_services local.h5tap/local.h5tap.TapService
adb -s "$S" shell settings put secure accessibility_enabled 1
```

输出应包含 `local.h5tap/local.h5tap.TapService`。如果之后点击没有反应，让用户在设备上打开：设置 → 辅助功能 → 已安装的服务 → H5 Tap，并点允许。

用广播下指令，不要写 `h5tap.cmd`。结果写在 `/sdcard/Android/data/local.h5tap/files/h5tap.txt`。

```bash
D=/sdcard/Android/data/local.h5tap/files
adb -s "$S" shell am broadcast -a local.h5tap.CMD -p local.h5tap --es op dump
sleep 1
adb -s "$S" shell cat $D/h5tap.txt
```

第一次 `dump` 写出的文件可能是空的，隔 1 到 2 秒再 `dump` 一次。仍是空文件或内容是 `SERVICE_NOT_RUNNING`，先按上面重新打开服务。

每行格式是 `left,top,right,bottom|类名|文字|描述`。可以按文字点击，也可以点矩形中心：

```bash
adb -s "$S" shell am broadcast -a local.h5tap.CMD -p local.h5tap --es op click --es text '文字'
adb -s "$S" shell am broadcast -a local.h5tap.CMD -p local.h5tap --es op tap --es x X --es y Y
```

点完先等待再截图。有些页面 `dump` 只能看到底栏或返回键，看不到正文，这时不要把空结果当成页面没打开，改看截图。

## 异常处理

先判断再操作。恢复顺序是：等待后重新截图 → 关闭弹窗 → 返回上一页 → 换一种读取或点击方式 → 强制关闭 App 后从头进入。

- 白屏或加载慢：等 2 到 4 秒再截图，不要连续点。
- 弹窗或广告：点关闭、不再提醒或叉号。不要点立即领取、开通、购买、升级。关闭按钮不在无障碍树里时，在截图上量出叉的中心再点。
- 误入其他页面：先返回。回不去就关掉 App，从任务入口重走。
- 点击无效：重新截图定位。原生点击无效就改用 `h5tap`，或反过来。不要沿用旧坐标。
- 中途息屏：不是点击成功。先唤醒解锁，确认还在原页面，再按页面状态继续。
- App 崩溃或退到桌面：重新打开，从任务入口再走一遍。
- ADB 短暂断开：按上下文里的连接信息重连。重连后先截图看当前页面，不要盲目重复上一步。
- 无障碍服务被关闭：重新打开，不要重装。
- 界面改版：按目标和页面文字自行寻找新入口，并在汇报里说明变化，方便之后更新 skill。

点过签到但结果不明时，先重新进入页面查状态。确认仍未签，才再点。不要因为没看到成功提示就连续点。

同一步换过方法、App 也重启过一次后仍无进展，就标记失败，并写清停在哪一步、试过什么。

登录失效、验证码、密码解锁、付费或授权确认，必须由用户处理。模型不得自行处理。

## 收尾

不论成败，汇报前都要收尾。期间改过屏幕超时，先改回原来的值：

```bash
adb -s "$S" shell am force-stop <包名>
adb -s "$S" shell settings put system screen_off_timeout <原值>
adb -s "$S" shell input keyevent KEYCODE_SLEEP
```

每个任务结束时关掉它的 App。全部任务结束后再恢复屏幕超时并息屏。不要把应用和屏幕留着。
