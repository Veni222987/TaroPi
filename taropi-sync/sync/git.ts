import { execFile } from "node:child_process";
import { existsSync } from "node:fs";

export interface SyncRepo {
  prepare(): Promise<{ dir: string; empty: boolean }>;
  publish(message: string): Promise<boolean>;
}

const TIMEOUT_MS = 30_000;
const FALLBACK_BRANCH = "main";
const FALLBACK_NAME = "taropi-sync";
const FALLBACK_EMAIL = "taropi-sync@localhost";

// createGitRepo 基于 execFile 的仓库实现：禁止交互式凭据提示、限制 ssh 等待并设置 30 秒超时。
export function createGitRepo(url: string, dir: string): SyncRepo {
  return {
    async prepare() {
      if (!existsSync(dir)) await git(["clone", url, dir], process.cwd());
      else await git(["remote", "set-url", "origin", url], dir);
      await git(["fetch", "origin"], dir);
      const branch = await remoteHead(dir);
      if (!branch) {
        await git(["checkout", "--orphan", FALLBACK_BRANCH], dir);
        await git(["rm", "-rf", "--ignore-unmatch", "."], dir);
        return { dir, empty: true };
      }
      await git(["checkout", "-B", branch, `origin/${branch}`], dir);
      await git(["reset", "--hard", `origin/${branch}`], dir);
      return { dir, empty: false };
    },
    async publish(message) {
      await git(["add", "-A"], dir);
      const clean = await gitOk(["diff", "--cached", "--quiet"], dir);
      if (clean) return false;
      const branch = await currentBranch(dir);
      await git(["-c", `user.name=${FALLBACK_NAME}`, "-c", `user.email=${FALLBACK_EMAIL}`, "commit", "-m", message], dir);
      await git(["push", "-u", "origin", `HEAD:${branch}`], dir);
      return true;
    },
  };
}

async function remoteHead(dir: string): Promise<string | undefined> {
  await git(["remote", "set-head", "origin", "-a"], dir).catch(() => undefined);
  const head = await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], dir).catch(() => "");
  const branch = head.trim().replace(/^origin\//, "");
  if (branch) return branch;
  const fallback = await git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${FALLBACK_BRANCH}`], dir).catch(() => "");
  return fallback.trim() ? FALLBACK_BRANCH : undefined;
}

async function currentBranch(dir: string): Promise<string> {
  const branch = (await git(["branch", "--show-current"], dir)).trim();
  return branch || FALLBACK_BRANCH;
}

function git(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, timeout: TIMEOUT_MS, env: gitEnv(), maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(gitError(args, stderr, error)));
      else resolve(stdout);
    });
  });
}

function gitOk(args: string[], cwd: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, timeout: TIMEOUT_MS, env: gitEnv() }, (error, _stdout, stderr) => {
      if (!error) resolve(true);
      else if (typeof error === "object" && error && "code" in error && error.code === 1) resolve(false);
      else reject(new Error(gitError(args, stderr, error)));
    });
  });
}

function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" };
}

function gitError(args: string[], stderr: string, error: unknown): string {
  const detail = stderr.trim() || (error instanceof Error ? error.message : String(error));
  return `git ${args[0]} 失败：${detail}`;
}
