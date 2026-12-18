import { appendFile, mkdir, mkdtemp, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getFastResumeIndexPath, loadIndex, mergeAndSaveIndex } from "./index-store.ts";
import { scanSessionMetadata } from "./scanner.ts";

let dir: string;
let index: string;
const noDeletes = new Set<string>();

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fast-resume-index-"));
  index = getFastResumeIndexPath(dir);
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function createRecord(id: string) {
  const file = join(dir, id + ".jsonl");
  await writeFile(file, JSON.stringify({ type: "session", id, cwd: dir }) + "\n");
  return [file, (await scanSessionMetadata(file, await stat(file)))!.record] as const;
}

describe("会话磁盘索引", () => {
  it("空变更不写入，缺失、损坏、版本升级可重新构建", async () => {
    await mergeAndSaveIndex(index, { upserts: new Map(), deletes: noDeletes });
    await expect(stat(index)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await loadIndex(index)).toEqual(new Map());
    await mkdir(dirname(index), { recursive: true });
    await writeFile(index, "{invalid");
    expect(await loadIndex(index)).toEqual(new Map());
    await writeFile(index, JSON.stringify({ version: 99, entries: {} }));
    expect(await loadIndex(index)).toEqual(new Map());
    const entry = await createRecord("fixed");
    await mergeAndSaveIndex(index, { upserts: new Map([entry]), deletes: noDeletes });
    expect(await loadIndex(index)).toEqual(new Map([[entry[0], JSON.parse(JSON.stringify(entry[1]))]]));
  });

  it("独立进程并发写不同条目，合并后保留全部记录且不残留锁", async () => {
    const records = await Promise.all(["first", "second", "third"].map(createRecord));
    const moduleUrl = new URL("./index-store.ts", import.meta.url).href;
    const script = `import { mergeAndSaveIndex } from ${JSON.stringify(moduleUrl)}; const [path, pair] = JSON.parse(process.argv[1]); await mergeAndSaveIndex(path,{upserts:new Map([pair]),deletes:new Set()});`;
    await Promise.all(records.map((entry) => new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, JSON.stringify([index, entry])], { stdio: "ignore" });
      child.once("error", reject);
      child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`exit ${code}`)));
    })));
    expect([...await loadIndex(index)].map(([, row]) => row.id).sort()).toEqual(["first", "second", "third"]);
    expect(await readdir(dirname(index))).toEqual(["index.json"]);
  });

  it("持锁进程退出后回收其锁并继续写入", async () => {
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    const pid = child.pid!;
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`exit ${code}`)));
    });
    await mkdir(`${index}.lock`, { recursive: true });
    await writeFile(join(`${index}.lock`, `${pid}-00000000-0000-0000-0000-000000000000`), "");
    const entry = await createRecord("new-owner");
    await mergeAndSaveIndex(index, { upserts: new Map([entry]), deletes: noDeletes });
    expect((await loadIndex(index)).get(entry[0])?.id).toBe("new-owner");
    expect(await readdir(dirname(index))).toEqual(["index.json"]);
  });

  it("以文件当前版本合并，不写过期结果或误删仍存在的路径", async () => {
    const stale = await createRecord("session");
    const path = stale[0];
    await appendFile(path, '{"type":"session_info","name":"更新"}\n');
    const latest = (await scanSessionMetadata(path, await stat(path)))!.record;
    await Promise.all([
      mergeAndSaveIndex(index, { upserts: new Map([[path, latest]]), deletes: noDeletes }),
      mergeAndSaveIndex(index, { upserts: new Map([stale]), deletes: new Set([path]) }),
    ]);
    expect((await loadIndex(index)).get(path)?.name).toBe("更新");
    await unlink(path);
    await mergeAndSaveIndex(index, { upserts: new Map(), deletes: new Set([path]) });
    expect(await loadIndex(index)).toEqual(new Map());
  });
});
