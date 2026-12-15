import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_RULES, defaultSyncConfig, loadSyncConfig, saveSyncConfig } from "./config.ts";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function configFile(): string {
  const directory = mkdtempSync(join(tmpdir(), "taropi-sync-config-"));
  directories.push(directory);
  return join(directory, "config.json");
}

describe("同步配置", () => {
  it("缺失时返回默认配置", () => {
    const loaded = loadSyncConfig(configFile());
    expect(loaded.error).toBeUndefined();
    expect(loaded.config).toEqual(defaultSyncConfig());
    expect(loaded.config.rules).toEqual(DEFAULT_RULES);
    expect(loaded.config.autoSync).toBe(true);
  });

  it("默认规则同步快捷键和插件设置，不同步 settings、模型别名和 PREAMBLE", () => {
    expect(DEFAULT_RULES).toEqual([
      { path: "keybindings.json" },
      { path: "permissions.json" },
      { path: "plan.json" },
      { path: "web-search.json" },
      { path: "ask-user-question.json" },
      { path: "compact-tools.json" },
    ]);
    const paths = DEFAULT_RULES.map((rule) => rule.path);
    expect(paths).not.toContain("settings.json");
    expect(paths).not.toContain("model-aliases.json");
    expect(paths).not.toContain("PREAMBLE.md");
  });

  it("损坏 JSON 回退默认值并说明原因", () => {
    const file = configFile();
    writeFileSync(file, "{broken", "utf8");
    const loaded = loadSyncConfig(file);
    expect(loaded.config.rules).toEqual(DEFAULT_RULES);
    expect(loaded.error).toContain("不是合法 JSON");
  });

  it("丢弃越界、绝对路径、凭据和空键规则", () => {
    const file = configFile();
    writeFileSync(file, JSON.stringify({
      version: 1,
      repo: "git@github.com:user/pi-sync.git",
      autoSync: false,
      rules: [
        { path: "keybindings.json" },
        { path: "../secret.json" },
        { path: "/etc/passwd" },
        { path: "auth.json" },
        { path: "sessions/current.jsonl" },
        { path: "settings.json", keys: [] },
        { path: "notes.md" },
      ],
    }), "utf8");
    const loaded = loadSyncConfig(file);
    expect(loaded.config.rules.map((rule) => rule.path)).toEqual(["keybindings.json", "notes.md"]);
    expect(loaded.config.autoSync).toBe(false);
    expect(loaded.error).toContain("已丢弃");
  });

  it("保存时保留已有规则，首次保存生成默认规则", () => {
    const file = configFile();
    saveSyncConfig({ version: 1, repo: "git@github.com:user/pi-sync.git", autoSync: true, rules: [{ path: "PREAMBLE.md" }] }, file);
    expect(loadSyncConfig(file).config.rules).toEqual([{ path: "PREAMBLE.md" }]);
    expect(readFileSync(file, "utf8")).not.toContain(".tmp");

    const fresh = configFile();
    saveSyncConfig(defaultSyncConfig(), fresh);
    expect(loadSyncConfig(fresh).config.rules).toEqual(DEFAULT_RULES);
  });
});
