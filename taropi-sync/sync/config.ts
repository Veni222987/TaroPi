import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";

export interface SyncRule {
  path: string;
  keys?: string[];
}

export interface SyncConfig {
  version: 1;
  repo?: string;
  autoSync: boolean;
  rules: SyncRule[];
}

export const DEFAULT_SETTING_KEYS = [
  "theme",
  "hideThinkingBlock",
  "outputPad",
  "editorPaddingX",
  "doubleEscapeAction",
  "steeringMode",
  "treeFilterMode",
  "showHardwareCursor",
];

export const DEFAULT_RULES: SyncRule[] = [
  { path: "keybindings.json" },
  { path: "settings.json", keys: [...DEFAULT_SETTING_KEYS] },
];

// SYNC_REPO_COMPONENT Git 仓库里本插件占用的目录，与其他同步组件同级。
export const SYNC_REPO_COMPONENT = "taropi";

const FORBIDDEN_PATHS = new Set(["auth.json"]);

// getAgentDirectory 返回 Pi 用户配置目录，支持 PI_CODING_AGENT_DIR 覆盖。
export function getAgentDirectory(): string {
  const override = process.env.PI_CODING_AGENT_DIR?.trim();
  return override ? resolve(override) : join(homedir(), ".pi", "agent");
}

// getSyncDirectory 返回 <agentDir>/taropi/sync，支持 PI_CODING_AGENT_DIR 覆盖。
export function getSyncDirectory(): string {
  return join(getAgentDirectory(), "taropi", "sync");
}

// defaultSyncConfig 返回缺失配置时使用的默认值：自动同步开启，规则覆盖快捷键和 settings 偏好字段。
export function defaultSyncConfig(): SyncConfig {
  return { version: 1, autoSync: true, rules: DEFAULT_RULES.map(cloneRule) };
}

// loadSyncConfig 读取 config.json，缺失时返回默认配置，损坏或字段非法时逐项回退并带回错误说明。
export function loadSyncConfig(file?: string): { config: SyncConfig; error?: string } {
  const target = file ?? join(getSyncDirectory(), "config.json");
  let raw: string;
  try {
    raw = readFileSync(target, "utf8");
  } catch (error) {
    if (isNotFound(error)) return { config: defaultSyncConfig() };
    return { config: defaultSyncConfig(), error: `无法读取同步配置：${errorText(error)}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(raw));
  } catch (error) {
    return { config: defaultSyncConfig(), error: `同步配置不是合法 JSON：${errorText(error)}` };
  }
  if (!isRecord(parsed)) return { config: defaultSyncConfig(), error: "同步配置必须是 JSON 对象，已回退默认值" };
  return normalizeConfig(parsed);
}

// saveSyncConfig 原子写入 config.json，保留已有 rules。
export function saveSyncConfig(config: SyncConfig, file?: string): void {
  const target = file ?? join(getSyncDirectory(), "config.json");
  writeAtomic(target, `${JSON.stringify({ version: 1, repo: config.repo, autoSync: config.autoSync, rules: config.rules }, null, 2)}\n`);
}

function normalizeConfig(value: Record<string, unknown>): { config: SyncConfig; error?: string } {
  const problems: string[] = [];
  const repo = readRepo(value.repo, problems);
  const autoSync = typeof value.autoSync === "boolean" ? value.autoSync : true;
  if (value.autoSync !== undefined && typeof value.autoSync !== "boolean") problems.push("autoSync 不是布尔值，已按开启处理");
  const rules = readRules(value.rules, problems);
  return { config: { version: 1, repo, autoSync, rules }, error: problems.length ? problems.join("；") : undefined };
}

function readRepo(value: unknown, problems: string[]): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || /\s/.test(value)) {
    problems.push("repo 必须是不含空白的仓库地址，已忽略");
    return undefined;
  }
  return value;
}

function readRules(value: unknown, problems: string[]): SyncRule[] {
  if (value === undefined) return DEFAULT_RULES.map(cloneRule);
  if (!Array.isArray(value)) {
    problems.push("rules 必须是数组，已使用默认规则");
    return DEFAULT_RULES.map(cloneRule);
  }
  const rules: SyncRule[] = [];
  for (const [index, item] of value.entries()) {
    const rule = readRule(item);
    if (rule) rules.push(rule);
    else problems.push(`已丢弃第 ${index + 1} 条同步规则`);
  }
  return rules;
}

function readRule(value: unknown): SyncRule | undefined {
  if (!isRecord(value) || typeof value.path !== "string" || !isSafeRulePath(value.path)) return undefined;
  if (value.keys === undefined) return { path: normalizeRulePath(value.path) };
  if (!Array.isArray(value.keys) || value.keys.length === 0) return undefined;
  const keys: string[] = [];
  for (const key of value.keys) {
    if (typeof key !== "string" || key.split(".").some((part) => part.length === 0)) return undefined;
    keys.push(key);
  }
  return { path: normalizeRulePath(value.path), keys };
}

function isSafeRulePath(value: string): boolean {
  const normalized = normalizeRulePath(value);
  if (!normalized || normalized === "." || isAbsolute(value) || normalized.split("/").includes("..")) return false;
  const root = normalized.split("/")[0] ?? normalized;
  return !FORBIDDEN_PATHS.has(normalized) && root !== "sessions";
}

function normalizeRulePath(value: string): string {
  return posix.normalize(value.replaceAll("\\", "/")).replace(/^\.\//, "");
}

function cloneRule(rule: SyncRule): SyncRule {
  return rule.keys ? { path: rule.path, keys: [...rule.keys] } : { path: rule.path };
}

function writeAtomic(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, content, "utf8");
  renameSync(temporary, file);
}

function stripBom(value: string): string {
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
