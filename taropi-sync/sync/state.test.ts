import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadSyncState, saveSyncState } from "./state.ts";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function stateFile(): string {
  const directory = mkdtempSync(join(tmpdir(), "taropi-sync-state-"));
  directories.push(directory);
  return join(directory, "state.json");
}

describe("同步基线", () => {
  it("缺失时返回空基线", () => {
    expect(loadSyncState("repo", stateFile())).toEqual({ version: 1, repo: "repo", bases: {} });
  });

  it("损坏、版本不符或仓库变更时清空基线", () => {
    for (const content of ["{broken", JSON.stringify({ version: 2, repo: "repo", bases: { a: "1" } }), JSON.stringify({ version: 1, repo: "other", bases: { a: "1" } })]) {
      const file = stateFile();
      writeFileSync(file, content, "utf8");
      expect(loadSyncState("repo", file).bases).toEqual({});
    }
  });

  it("正常读写并忽略非字符串基线", () => {
    const file = stateFile();
    writeFileSync(file, JSON.stringify({ version: 1, repo: "repo", bases: { "keybindings.json": "abc", bad: 1 } }), "utf8");
    expect(loadSyncState("repo", file).bases).toEqual({ "keybindings.json": "abc" });
    saveSyncState({ version: 1, repo: "repo", bases: { "settings.json": "def" } }, file);
    expect(loadSyncState("repo", file).bases).toEqual({ "settings.json": "def" });
  });
});
