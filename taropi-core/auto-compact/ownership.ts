import { randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isProcessAlive } from "./liveness.ts";
import { getRegistryDirectory } from "./registry.ts";

// claimSessionForScanner 独占离线压缩；扫描器必须在拿到锁后再次读在线心跳。
export async function claimSessionForScanner(sessionId: string): Promise<(() => Promise<void>) | undefined> {
  const path = lockPath(sessionId);
  if (await isOfflineCompacting(sessionId)) return undefined;
  const owner = `${process.pid}-${randomUUID()}`;
  const temporary = `${path}.${owner}.tmp`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await mkdir(temporary, { mode: 0o700 });
  try {
    await writeFile(join(temporary, owner), "", { flag: "wx", mode: 0o600 });
    try {
      await rename(temporary, path);
    } catch (error) {
      if (hasCode(error, "EEXIST") || hasCode(error, "ENOTEMPTY")) return undefined;
      throw error;
    }
    return () => release(path, owner);
  } finally {
    await release(temporary, owner);
  }
}

// isOfflineCompacting 在发布在线心跳后检查离线占用，并回收已退出进程的锁。
export async function isOfflineCompacting(sessionId: string): Promise<boolean> {
  const path = lockPath(sessionId);
  const owners = await readdir(path).catch((error: unknown) => {
    if (hasCode(error, "ENOENT")) return [];
    throw error;
  });
  for (const owner of owners) {
    const pid = Number(/^(\d+)-[\da-f-]{36}$/.exec(owner)?.[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || isProcessAlive(pid)) return true;
    await release(path, owner);
  }
  if (!owners.length) await rmdir(path).catch(() => undefined);
  return false;
}

function lockPath(sessionId: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(sessionId)) throw new Error("无效的会话 ID");
  return join(getRegistryDirectory(), "claims", `${sessionId}.lock`);
}

async function release(path: string, owner: string): Promise<void> {
  await unlink(join(path, owner)).catch(() => undefined);
  await rmdir(path).catch(() => undefined);
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
