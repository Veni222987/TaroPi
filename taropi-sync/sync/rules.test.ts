import { describe, expect, it } from "vitest";
import { applyRule, hashText, projectRule } from "./rules.ts";

const newline = String.fromCharCode(10);

function text(lines: string[]): string {
  return `${lines.join(newline)}${newline}`;
}

describe("同步投影", () => {
  it("整文件规则保留原文，缺失文件返回 undefined", () => {
    const source = text(["{", '  "app.clear": []', "}"]);
    expect(projectRule({ path: "keybindings.json" }, source)).toBe(source);
    expect(projectRule({ path: "missing.json" }, undefined)).toBeUndefined();
  });

  it("按嵌套点路径抽取存在的键并稳定排序", () => {
    const source = `${String.fromCharCode(0xfeff)}${JSON.stringify({ zebra: 1, theme: "dark", notices: { cacheMisses: true, other: false } })}`;
    const projected = projectRule({ path: "settings.json", keys: ["notices.cacheMisses", "theme", "missing"] }, source);
    expect(JSON.parse(projected ?? "{}")).toEqual({ notices: { cacheMisses: true }, theme: "dark" });
    expect(projected?.indexOf('"notices"')).toBeLessThan(projected?.indexOf('"theme"') ?? -1);
  });

  it("非法 JSON 抛出包含文件名的错误", () => {
    expect(() => projectRule({ path: "settings.json", keys: ["theme"] }, "{broken")).toThrow("settings.json");
    expect(() => projectRule({ path: "settings.json", keys: ["theme"] }, "[]")).toThrow("JSON 对象");
  });

  it("键规则只覆盖目标键并保留其余字段和原有顺序", () => {
    const local = text(["{", '  "packages": ["local"],', '  "theme": "light",', '  "outputPad": 1', "}"]);
    const projected = text(["{", '  "theme": "dark"', "}"]);
    const applied = applyRule({ path: "settings.json", keys: ["theme", "hideThinkingBlock"] }, local, projected);
    const parsed = JSON.parse(applied) as Record<string, unknown>;
    expect(parsed).toEqual({ packages: ["local"], theme: "dark", outputPad: 1 });
    expect(Object.keys(parsed)).toEqual(["packages", "theme", "outputPad"]);
  });

  it("新键追加到末尾，整文件规则补结尾换行", () => {
    const local = text(["{", '  "theme": "dark"', "}"]);
    const projected = text(["{", '  "showHardwareCursor": true', "}"]);
    const applied = applyRule({ path: "settings.json", keys: ["showHardwareCursor"] }, local, projected);
    expect(Object.keys(JSON.parse(applied) as object)).toEqual(["theme", "showHardwareCursor"]);
    const withNewline = text(["{}"]);
    expect(applyRule({ path: "keybindings.json" }, undefined, "{}")).toBe(withNewline);
    expect(applyRule({ path: "keybindings.json" }, undefined, withNewline)).toBe(withNewline);
  });

  it("相同文本产生相同哈希", () => {
    expect(hashText("same")).toBe(hashText("same"));
    expect(hashText("same")).not.toBe(hashText("different"));
  });
});
