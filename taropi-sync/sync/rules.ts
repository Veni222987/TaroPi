import { createHash } from "node:crypto";
import type { SyncRule } from "./config.ts";

type JsonRecord = Record<string, unknown>;

// projectRule 按规则生成规范化投影文本；文件缺失返回 undefined，JSON 非法时抛出可读错误。
export function projectRule(rule: SyncRule, text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  if (!rule.keys) return text;
  const source = parseJson(text, rule.path);
  const projected: JsonRecord = {};
  for (const key of [...rule.keys].sort()) assignPath(projected, key, readPath(source, key));
  return serialize(projected);
}

// applyRule 把仓库投影写回本地文本：整文件直接替换，键规则只覆盖投影中存在的键。
export function applyRule(rule: SyncRule, localText: string | undefined, projected: string): string {
  if (!rule.keys) return projected.endsWith("\n") ? projected : `${projected}\n`;
  const incoming = parseJson(projected, rule.path);
  const local = localText === undefined ? {} : parseJson(localText, rule.path);
  for (const key of rule.keys) {
    const value = readPath(incoming, key);
    if (value !== undefined) assignPath(local, key, value);
  }
  return `${JSON.stringify(local, null, 2)}\n`;
}

// hashText 计算投影的 sha256，用作三方同步基线。
export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function parseJson(text: string, path: string): JsonRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(text));
  } catch (error) {
    throw new Error(`${path} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed)) throw new Error(`${path} 必须是 JSON 对象`);
  return parsed;
}

function readPath(source: JsonRecord, path: string): unknown {
  let current: unknown = source;
  for (const part of path.split(".")) {
    if (!isRecord(current) || !Object.hasOwn(current, part)) return undefined;
    current = current[part];
  }
  return current;
}

function assignPath(target: JsonRecord, path: string, value: unknown): void {
  if (value === undefined) return;
  const parts = path.split(".");
  let current = target;
  for (const part of parts.slice(0, -1)) {
    const next = current[part];
    if (!isRecord(next)) current[part] = {};
    current = current[part] as JsonRecord;
  }
  const leaf = parts.at(-1);
  if (leaf) current[leaf] = structuredClone(value);
}

function serialize(value: JsonRecord): string {
  return `${JSON.stringify(sortKeys(value), null, 2)}\n`;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]));
}

function stripBom(value: string): string {
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
