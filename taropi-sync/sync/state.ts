import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getSyncDirectory } from "./config.ts";

export interface SyncState {
  version: 1;
  repo: string;
  bases: Record<string, string>;
}

// loadSyncState 读取 state.json；缺失、损坏、版本不符或 repo 不同时返回空基线。
export function loadSyncState(repo: string, file?: string): SyncState {
  const target = file ?? join(getSyncDirectory(), "state.json");
  try {
    const parsed: unknown = JSON.parse(stripBom(readFileSync(target, "utf8")));
    if (!isRecord(parsed) || parsed.version !== 1 || parsed.repo !== repo || !isRecord(parsed.bases)) return emptyState(repo);
    const bases: Record<string, string> = {};
    for (const [path, hash] of Object.entries(parsed.bases)) {
      if (typeof hash === "string") bases[path] = hash;
    }
    return { version: 1, repo, bases };
  } catch {
    return emptyState(repo);
  }
}

// saveSyncState 原子写入 state.json。
export function saveSyncState(state: SyncState, file?: string): void {
  const target = file ?? join(getSyncDirectory(), "state.json");
  mkdirSync(dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  renameSync(temporary, target);
}

function emptyState(repo: string): SyncState {
  return { version: 1, repo, bases: {} };
}

function stripBom(value: string): string {
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
