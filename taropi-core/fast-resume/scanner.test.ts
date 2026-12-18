import { appendFile, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scanSessionMetadata, toSessionInfo, type FastSessionRecord } from "./scanner.ts";

const TIME = "2026-01-01T00:00:00.000Z";
const HEADER = JSON.stringify({ type: "session", id: "branch", cwd: "/project", parentSession: "/parent.jsonl", timestamp: TIME });
const line = (type: string, fields: object) => JSON.stringify({ type, ...fields });
const msg = (content: string, timestamp = Date.parse(TIME)) => line("message", { timestamp: TIME, message: { role: "user", content, timestamp } });
let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fast-resume-scanner-"));
  file = join(dir, "branch.jsonl");
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function scan(cached?: FastSessionRecord, signal?: AbortSignal) {
  return scanSessionMetadata(file, await stat(file), cached, signal);
}

describe("会话元数据扫描", () => {
  it("保留父会话、首条用户消息、标题和消息时间，不构建正文索引", async () => {
    const timestamp = Date.parse(TIME) + 10;
    await writeFile(file, [HEADER, msg("你好 🐧", timestamp), line("session_info", { name: " 分支标题 " }), ""].join("\n"));
    const result = await scan();
    expect(result?.cacheable).toBe(true);
    expect(toSessionInfo(file, result!.record)).toMatchObject({ id: "branch", cwd: "/project", parentSessionPath: "/parent.jsonl",
      firstMessage: "你好 🐧", messageCount: 1, name: "分支标题", modified: new Date(timestamp), allMessagesText: "" });
  });

  it("不将诊断对象的时间戳误作消息时间", async () => {
    const timestamp = Date.parse(TIME) + 101;
    const reply = line("message", { timestamp: TIME, message: {
      role: "assistant", content: "x".repeat(1024), timestamp, diagnostics: { timestamp: timestamp + 900 },
    } });
    await writeFile(file, [HEADER, msg("提问"), reply, ""].join("\n"));
    expect((await scan())?.record.activityMs).toBe(timestamp);
  });

  it("跨块处理超长消息、标题清空、非规范空格和损坏行", async () => {
    const timestamp = Date.parse(TIME) + 100;
    const large = msg("x".repeat(1_600_000), timestamp);
    const filler = " ".repeat(256 * 1024 - 12 - HEADER.length - 1);
    await writeFile(file, [HEADER, filler + line("session_info", { name: "跨块标题" }), `  ${msg("首句")}`,
      large, '{"type":"message","message":broken}', line("session_info", { name: " " }), ""].join("\n"));
    const result = await scan();
    expect(result?.record).toMatchObject({ messageCount: 2, firstMessage: "首句", activityMs: timestamp });
    expect(result?.record.name).toBeUndefined();
  });

  it("对齐到完整换行再缓存，追加消息与标题后不重复计数", async () => {
    await writeFile(file, [HEADER, msg("第一条"), line("session_info", { name: "旧标题" }), ""].join("\n"));
    const initial = (await scan())!.record;
    await appendFile(file, '{"type":"message","mess');
    const partial = await scan(initial);
    expect(partial).toMatchObject({ cacheable: false, record: { scannedBytes: initial.size, messageCount: 1 } });
    await appendFile(file, 'age":{"role":"user","content":"第二条"}}\n' + line("session_info", { name: "新标题" }) + "\n");
    expect(await scan(initial)).toMatchObject({ cacheable: true, record: { name: "新标题", firstMessage: "第一条", messageCount: 2 } });
  });

  it("同路径新文件即使开头完全相同也不会复用旧消息计数", async () => {
    const common = [HEADER, msg("同前缀"), line("custom", { data: "a".repeat(8192) }), ""].join("\n");
    await writeFile(file, common + msg("旧消息") + "\n");
    const initial = (await scan())!.record;
    const replacement = join(dir, "replacement");
    await writeFile(replacement, common + line("custom", { data: "b".repeat(4096) }) + "\n");
    await rename(replacement, file);
    expect(await scan(initial)).toMatchObject({ cacheable: true, record: { messageCount: 1 } });
    await writeFile(file, HEADER + "\n");
    expect(await scan(initial)).toMatchObject({ cacheable: true, record: { messageCount: 0 } });
  });

  it("捕获发现后变动、缺失、无效会话和取消", async () => {
    await writeFile(file, HEADER + "\n");
    const snapshot = await stat(file);
    await appendFile(file, msg("刚追加") + "\n");
    expect(await scanSessionMetadata(file, snapshot)).toBeNull();
    expect(await scanSessionMetadata(join(dir, "gone"), snapshot)).toBeNull();
    await expect(scan(undefined, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
    await writeFile(file, "not json\n");
    expect(await scan()).toBeNull();
  });
});
