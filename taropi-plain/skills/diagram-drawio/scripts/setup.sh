#!/bin/bash
# 幂等配置 Pi 原生 drawio MCP、创建数据目录并安装无头浏览器。
# 用法：bash setup.sh [--dry-run] [--no-browser]
# 依赖：node、npx。PI_MCP_CONFIG 仅覆盖本脚本的写入位置；Pi 按自身规则加载配置。
set -euo pipefail

DRY_RUN=0
INSTALL_BROWSER=1
HERE="$(cd "$(dirname "$0")" && pwd)"
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --no-browser) INSTALL_BROWSER=0 ;;
    -h|--help) sed -n '2,4p' "$0"; exit 0 ;;
    *) echo "未知参数: $arg" >&2; exit 2 ;;
  esac
done

CONFIG="${PI_MCP_CONFIG:-${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/mcp.json}"
DATA_ROOT="${XDG_DATA_HOME:-$HOME/.local/share}/next-drawio"
SRC_DIR="$DATA_ROOT/src"
EXPORT_DIR="$DATA_ROOT/exported"

fail() {
  echo "失败: $1" >&2
  echo "修复提示: $2" >&2
  exit 1
}

run() {
  if [ "$DRY_RUN" = 1 ]; then
    echo "[dry-run] $*"
  else
    "$@"
  fi
}

check_requirements() {
  command -v node >/dev/null || fail "缺少 node" "安装 Node.js 18 及以上版本"
  command -v npx >/dev/null || fail "缺少 npx" "安装 npm（随 Node.js 提供）"
}

# merge_config 合并 drawio 条目，不覆盖已有的传输和环境配置。
# 输出 created、updated 或 unchanged；dry-run 时不落盘。
merge_config() {
  CONFIG="$CONFIG" SRC_DIR="$SRC_DIR" DRY_RUN="$DRY_RUN" node -e '
const fs = require("node:fs");
const path = require("node:path");
const { CONFIG, SRC_DIR, DRY_RUN } = process.env;
const { randomUUID } = require("node:crypto");
let root = { $schema: "https://pi.dev/schemas/mcp.schema.json", mcpServers: {} };
let existed = false;
if (fs.existsSync(CONFIG)) {
  existed = true;
  try {
    root = JSON.parse(fs.readFileSync(CONFIG, "utf8"));
  } catch (error) {
    console.error("解析失败: " + error.message);
    process.exit(1);
  }
}
if (!root || typeof root !== "object" || Array.isArray(root)) {
  console.error("配置文件顶层不是对象");
  process.exit(1);
}
root.mcpServers ??= {};
if (typeof root.mcpServers !== "object" || Array.isArray(root.mcpServers)) throw new Error("mcpServers 不是对象");
const before = JSON.stringify(root);
let entry = root.mcpServers.drawio;
const isNew = !entry;
if (isNew) {
  entry = {
    command: "npx",
    args: ["-y", "@next-ai-drawio/mcp-server@latest"],
    description: "next-ai-draw-io: draw.io MCP server",
  };
}
if (typeof entry !== "object" || Array.isArray(entry) || !entry.command) throw new Error("drawio 不是 stdio 配置");
entry.env ??= {};
if (typeof entry.env !== "object" || Array.isArray(entry.env)) throw new Error("drawio.env 不是对象");
if (!entry.env.DRAWIO_DATA_DIR) entry.env.DRAWIO_DATA_DIR = SRC_DIR;
if (!entry.env.BROWSER) entry.env.BROWSER = "none";
root.mcpServers.drawio = entry;
const changed = JSON.stringify(root) !== before || !existed;
if (changed && DRY_RUN !== "1") {
  fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
  if (existed) {
    const backup = CONFIG + ".bak-" + Date.now() + "-" + randomUUID();
    fs.writeFileSync(backup, fs.readFileSync(CONFIG), { mode: 0o600, flag: "wx" });
  }
  const tmp = CONFIG + ".tmp-" + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(root, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, CONFIG);
}
console.log(!changed ? "unchanged" : isNew ? "created" : "updated");
const dir = entry.env.DRAWIO_DATA_DIR;
if (dir !== SRC_DIR) console.error("提示: 已有 DRAWIO_DATA_DIR=" + dir + "，保持不变，未改成 " + SRC_DIR);
'
}

main() {
  check_requirements
  echo "配置文件: $CONFIG"
  echo "源文件目录: $SRC_DIR"
  echo "导出目录: $EXPORT_DIR"

  local result
  result="$(merge_config)" || fail "合并 Pi MCP 配置失败" "手工修正 $CONFIG 为合法 JSON 后重跑（此时尚未改动该文件）"
  echo "drawio 条目: $result"

  run mkdir -p "$SRC_DIR" "$EXPORT_DIR"
  if [ "$INSTALL_BROWSER" = 1 ]; then
    if [ "$DRY_RUN" = 1 ]; then bash "$HERE/install-browser.sh" --dry-run; else bash "$HERE/install-browser.sh"; fi
  fi
  if [ "$DRY_RUN" = 1 ]; then
    echo "[dry-run] 未写入任何文件"
  elif [ "$result" != unchanged ]; then
    echo "在 Pi 中执行 /reload 使配置生效，再用 /mcp 检查 drawio 连接。"
  fi
}

main
