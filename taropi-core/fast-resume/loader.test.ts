import { appendFile, mkdir, mkdtemp, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getFastResumeIndexPath, loadIndex } from "./index-store.ts";
import { listFastSessions } from "./loader.ts";
import { scanSessionMetadata } from "./scanner.ts";

vi.mock("./scanner.ts", async (original) => {
  const module = await original<typeof import("./scanner.ts")>();
  return { ...module, scanSessionMetadata: vi.fn(module.scanSessionMetadata) };
});

let agentDir: string;
const cwd = resolve("/projects/one");
const other = resolve("/projects/two");
const projectDir = (path: string) => join(agentDir, "sessions", `--${path.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);

beforeEach(async () => { agentDir = await mkdtemp(join(tmpdir(), "fast-resume-loader-")); });
afterEach(async () => { vi.clearAllMocks(); await rm(agentDir, { recursive: true, force: true }); });

async function put(dir: string, id: string, cwd: string, parentSession?: string) {
  const path = join(dir, id + ".jsonl");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ type: "session", id, cwd, parentSession }) + "\n");
  return path;
}

describe("懒更新加载", () => {
  it("只加载对应范围，保留跨项目会话分支", async () => {
    const parent = await put(projectDir(other), "parent", other);
    await put(projectDir(cwd), "child", cwd, parent);
    const index = getFastResumeIndexPath(agentDir);
    expect((await loadIndex(index)).size).toBe(0);
    expect(await listFastSessions({ cwd, agentDir, scope: "current" })).toMatchObject([{ id: "child", parentSessionPath: parent }]);
    const all = await listFastSessions({ cwd, agentDir, scope: "all" });
    expect(all.map(({ id }) => id).sort()).toEqual(["child", "parent"]);
    await vi.waitFor(async () => expect((await loadIndex(index)).size).toBe(2));
  });

  it("不变的文件零重扫，追加只扫描变动项，已删除文件从索引清理", async () => {
    const path = await put(projectDir(cwd), "active", cwd);
    const stale = await put(projectDir(cwd), "stale", cwd);
    const options = { cwd, agentDir, scope: "current" } as const;
    const index = getFastResumeIndexPath(agentDir);
    await listFastSessions(options);
    await vi.waitFor(async () => expect((await loadIndex(index)).size).toBe(2));
    const initial = await stat(index);
    vi.mocked(scanSessionMetadata).mockClear();
    await listFastSessions(options);
    expect(scanSessionMetadata).not.toHaveBeenCalled();
    expect((await stat(index)).mtimeMs).toBe(initial.mtimeMs);
    await appendFile(path, '{"type":"session_info","name":"改名"}\n');
    await unlink(stale);
    expect(await listFastSessions(options)).toMatchObject([{ name: "改名" }]);
    expect(scanSessionMetadata).toHaveBeenCalledExactlyOnceWith(path, expect.anything(), expect.objectContaining({ id: "active" }), undefined);
    await vi.waitFor(async () => expect([...await loadIndex(index)].map(([, row]) => row.name)).toEqual(["改名"]));
  });

  it("当前项目范围并入指定子会话文件，即使子会话位于其他目录", async () => {
    const parent = await put(projectDir(cwd), "parent", cwd);
    const child = await put(projectDir(other), "worktree-child", other, parent);
    await put(projectDir(other), "unrelated", other);
    const sessions = await listFastSessions({ cwd, agentDir, scope: "current", extraPaths: [child] });
    expect(sessions.map(({ id }) => id).sort()).toEqual(["parent", "worktree-child"]);
    await vi.waitFor(async () => expect((await loadIndex(getFastResumeIndexPath(agentDir))).size).toBe(2));
  });

  it("自定义目录的当前范围按 cwd 过滤，全局不混入默认目录", async () => {
    const sessionDir = join(agentDir, "custom");
    await put(sessionDir, "local", cwd);
    await put(sessionDir, "external", other);
    await put(projectDir(cwd), "default", cwd);
    expect(await listFastSessions({ cwd, agentDir, sessionDir, scope: "current" })).toMatchObject([{ id: "local" }]);
    const all = await listFastSessions({ cwd, agentDir, sessionDir, scope: "all" });
    expect(all.map(({ id }) => id).sort()).toEqual(["external", "local"]);
    await vi.waitFor(async () => expect((await loadIndex(getFastResumeIndexPath(agentDir))).size).toBe(2));
  });
});
