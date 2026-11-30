import { execFile } from "node:child_process";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createGitRepo } from "./git.ts";

vi.mock("node:fs", () => ({ existsSync: vi.fn(() => true) }));
vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

const mockedExec = vi.mocked(execFile);

function succeed(stdout = ""): void {
  mockedExec.mockImplementation(((command: string, args: readonly string[], options: unknown, callback?: (error: NodeJS.ErrnoException | null, stdout: string, stderr: string) => void) => {
    const done = typeof options === "function" ? options : callback;
    done?.(null, stdout, "");
    return {} as never;
  }) as unknown as typeof execFile);
}

describe("git 镜像", () => {
  beforeEach(() => {
    mockedExec.mockReset();
  });

  it("已有仓库时 fetch 后重置到远程默认分支", async () => {
    mockedExec.mockImplementation(((command: string, args: readonly string[], options: unknown, callback?: (error: NodeJS.ErrnoException | null, stdout: string, stderr: string) => void) => {
      const done = typeof options === "function" ? options : callback;
      const gitArgs = args;
      done?.(null, gitArgs[0] === "symbolic-ref" ? "origin/main\n" : "", "");
      return {} as never;
    }) as unknown as typeof execFile);
    await expect(createGitRepo("git@github.com:user/pi-sync.git", "/tmp/repo").prepare()).resolves.toEqual({ dir: "/tmp/repo", empty: false });
    const commands = mockedExec.mock.calls.map((call) => (call[1] as string[]).join(" "));
    expect(commands).toEqual([
      "remote set-url origin git@github.com:user/pi-sync.git",
      "fetch origin",
      "remote set-head origin -a",
      "symbolic-ref --short refs/remotes/origin/HEAD",
      "checkout -B main origin/main",
      "reset --hard origin/main",
    ]);
    expect(mockedExec.mock.calls[1]?.[2]).toMatchObject({ env: expect.objectContaining({ GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" }), timeout: 30_000 });
  });

  it("origin/HEAD 缺失但 origin/main 存在时仍使用 main", async () => {
    mockedExec.mockImplementation(((command: string, args: readonly string[], options: unknown, callback?: (error: NodeJS.ErrnoException | null, stdout: string, stderr: string) => void) => {
      const done = typeof options === "function" ? options : callback;
      const gitArgs = args;
      if (gitArgs[0] === "symbolic-ref") done?.(Object.assign(new Error("missing"), { code: 128 }), "", "missing");
      else if (gitArgs[0] === "rev-parse") done?.(null, "abc123\n", "");
      else done?.(null, "", "");
      return {} as never;
    }) as unknown as typeof execFile);
    await expect(createGitRepo("git@github.com:user/pi-sync.git", "/tmp/repo").prepare()).resolves.toEqual({ dir: "/tmp/repo", empty: false });
    expect(mockedExec.mock.calls.map((call) => (call[1] as readonly string[]).join(" ")).at(-1)).toBe("reset --hard origin/main");
  });

  it("空仓库使用 main 孤立分支", async () => {
    succeed("");
    await expect(createGitRepo("git@github.com:user/pi-sync.git", "/tmp/repo").prepare()).resolves.toEqual({ dir: "/tmp/repo", empty: true });
    const commands = mockedExec.mock.calls.map((call) => (call[1] as readonly string[]).join(" "));
    expect(commands.at(-2)).toBe("checkout --orphan main");
    expect(commands.at(-1)).toBe("rm -rf --ignore-unmatch .");
    expect(commands.some((command) => command.startsWith("reset --hard"))).toBe(false);
  });

  it("没有暂存变更时不提交，推送失败时抛出 stderr", async () => {
    mockedExec.mockImplementation(((command: string, args: readonly string[], options: unknown, callback?: (error: NodeJS.ErrnoException | null, stdout: string, stderr: string) => void) => {
      const done = typeof options === "function" ? options : callback;
      const gitArgs = args;
      if (gitArgs.includes("--quiet")) done?.(Object.assign(new Error("dirty"), { code: 1 }), "", "");
      else if (gitArgs[0] === "push") done?.(Object.assign(new Error("failed"), { code: 1 }), "", "permission denied");
      else done?.(null, gitArgs[0] === "branch" ? "main\n" : "", "");
      return {} as never;
    }) as unknown as typeof execFile);
    await expect(createGitRepo("git@github.com:user/pi-sync.git", "/tmp/repo").publish("sync")).rejects.toThrow("permission denied");

    mockedExec.mockImplementation(((command: string, args: readonly string[], options: unknown, callback?: (error: NodeJS.ErrnoException | null, stdout: string, stderr: string) => void) => {
      const done = typeof options === "function" ? options : callback;
      done?.(null, "", "");
      return {} as never;
    }) as unknown as typeof execFile);
    await expect(createGitRepo("git@github.com:user/pi-sync.git", "/tmp/repo").publish("sync")).resolves.toBe(false);
  });
});
