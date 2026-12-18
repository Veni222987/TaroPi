import { createHash } from "node:crypto";
import { open, stat, type FileHandle } from "node:fs/promises";
import type { SessionInfo } from "@earendil-works/pi-coding-agent";

const CHUNK_BYTES = 256 * 1024;
const ANCHOR_BYTES = 4096;
const PREFIX_BYTES = 512;
const MAX_METADATA_BYTES = 1024 * 1024;
const MESSAGE_PREFIX = Buffer.from('{"type":"message",');
const MESSAGE_OPEN = /,"message"\s*:\s*\{\s*"role"\s*:\s*"(user|assistant)"/;
const ENTRY_TYPE = /^\s*\{\s*"type"\s*:\s*"([a-z_]+)"/;
const ENTRY_TIMESTAMP = /,"timestamp"\s*:\s*"([^"\\]+)"/;
const MESSAGE_TIMESTAMP = /,"timestamp"\s*:\s*(\d+)(?=\s*[,}])/g;

export interface FileStamp {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

export interface FastSessionRecord extends FileStamp {
  scannedBytes: number;
  headHash: string;
  boundaryHash: string;
  id: string;
  cwd: string;
  name?: string;
  parentSessionPath?: string;
  createdMs: number;
  activityMs: number;
  messageCount: number;
  firstMessage: string;
}

type ScanState = Omit<FastSessionRecord, keyof FileStamp | "scannedBytes" | "headHash" | "boundaryHash">;

// sameFileStamp 判断文件内容快照是否仍与索引对应。
export function sameFileStamp(a: FileStamp, b: FileStamp): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

// scanSessionMetadata 在有限内存中提取会话列表字段，优先续扫 Pi 追加的内容。
export async function scanSessionMetadata(
  path: string, stamp: FileStamp, cached?: FastSessionRecord, signal?: AbortSignal,
): Promise<{ record: FastSessionRecord; cacheable: boolean } | null> {
  signal?.throwIfAborted();
  try {
    const file = await open(path, "r");
    try {
      if (!sameFileStamp(stamp, await file.stat())) return null;
      const append = await canContinue(file, stamp, cached);
      const result = await scanLines(file, stamp.size, append ? cached : undefined, signal);
      if (!result.state) return null;
      const [headHash, boundaryHash] = await Promise.all([
        hashRange(file, 0, Math.min(stamp.size, ANCHOR_BYTES)),
        hashBoundary(file, result.scannedBytes),
      ]);
      const after = await stat(path);
      signal?.throwIfAborted();
      if (stamp.dev !== after.dev || stamp.ino !== after.ino) return null;
      return {
        record: { ...result.state, dev: stamp.dev, ino: stamp.ino, size: stamp.size, mtimeMs: stamp.mtimeMs,
          ctimeMs: stamp.ctimeMs, scannedBytes: result.scannedBytes, headHash, boundaryHash },
        cacheable: result.scannedBytes === stamp.size && sameFileStamp(stamp, after),
      };
    } finally {
      await file.close();
    }
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

// toSessionInfo 转成 Pi 选择器的输入，不加载或提供正文索引。
export function toSessionInfo(path: string, record: FastSessionRecord): SessionInfo {
  return { path, id: record.id, cwd: record.cwd, name: record.name, parentSessionPath: record.parentSessionPath,
    created: new Date(record.createdMs), modified: new Date(record.activityMs || record.createdMs || record.mtimeMs),
    messageCount: record.messageCount, firstMessage: record.firstMessage || "(no messages)", allMessagesText: "" };
}

async function canContinue(file: FileHandle, stamp: FileStamp, cached?: FastSessionRecord): Promise<boolean> {
  if (!cached || stamp.size <= cached.size || stamp.mtimeMs < cached.mtimeMs || cached.scannedBytes === 0 ||
      stamp.dev !== cached.dev || stamp.ino !== cached.ino) return false;
  // Pi 日常只追加；文件身份、开头与旧扫描边界用于识别替换和常见重写，不认证任意中段修改。
  const [head, boundary] = await Promise.all([
    hashRange(file, 0, Math.min(cached.size, ANCHOR_BYTES)), hashBoundary(file, cached.scannedBytes),
  ]);
  return head === cached.headHash && boundary === cached.boundaryHash;
}

async function hashRange(file: FileHandle, start: number, length: number): Promise<string> {
  const buffer = Buffer.allocUnsafe(length);
  let used = 0;
  while (used < length) {
    const { bytesRead } = await file.read(buffer, used, length - used, start + used);
    if (!bytesRead) break;
    used += bytesRead;
  }
  return createHash("sha256").update(buffer.subarray(0, used)).digest("hex").slice(0, 16);
}

function hashBoundary(file: FileHandle, end: number): Promise<string> {
  const length = Math.min(end, ANCHOR_BYTES);
  return hashRange(file, end - length, length);
}

async function scanLines(file: FileHandle, end: number, cached?: FastSessionRecord, signal?: AbortSignal) {
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  const carry = Buffer.allocUnsafe(MAX_METADATA_BYTES);
  let state: ScanState | undefined = cached && {
    id: cached.id, cwd: cached.cwd, name: cached.name, parentSessionPath: cached.parentSessionPath,
    createdMs: cached.createdMs, activityMs: cached.activityMs, messageCount: cached.messageCount, firstMessage: cached.firstMessage,
  };
  let position = cached?.scannedBytes ?? 0;
  let scannedBytes = position;
  let carryLength = 0;
  let overflow = false;
  let previousTail: Buffer | undefined;

  while (position < end) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, end - position), position);
    if (!bytesRead) break;
    const chunk = buffer.subarray(0, bytesRead);
    let start = 0;
    while (start < bytesRead) {
      const newline = chunk.indexOf(10, start);
      const limit = newline < 0 ? bytesRead : newline;
      if (carryLength || limit === bytesRead) {
        const copyBytes = Math.min(limit - start, carry.length - carryLength);
        buffer.copy(carry, carryLength, start, start + copyBytes);
        overflow ||= copyBytes < limit - start;
        carryLength += copyBytes;
      }
      if (limit === bytesRead) {
        if (carryLength >= carry.length) previousTail = Buffer.from(chunk.subarray(Math.max(start, limit - PREFIX_BYTES), limit));
        break;
      }
      if (carryLength) {
        const tail = overflow ? getLineTail(chunk.subarray(start, limit), previousTail) : undefined;
        state = consumeLine(state, carry.subarray(0, carryLength), tail);
      } else {
        state = consumeLine(state, chunk.subarray(start, limit));
      }
      carryLength = 0;
      overflow = false;
      previousTail = undefined;
      start = limit + 1;
      scannedBytes = position + start;
    }
    position += bytesRead;
  }
  // EOF 没有换行时允许展示完整记录，但不将它纳入复用快照，避免下一次追加重复计数。
  if (carryLength && !overflow) {
    const line = carry.subarray(0, carryLength);
    if (parseObject(line)) state = consumeLine(state, line);
  }
  return { state, scannedBytes };
}

function getLineTail(part: Buffer, previous?: Buffer): Buffer {
  if (!previous || part.length >= PREFIX_BYTES) return part.subarray(-PREFIX_BYTES);
  return Buffer.concat([previous.subarray(Math.max(0, previous.length - PREFIX_BYTES + part.length)), part]);
}

function consumeLine(state: ScanState | undefined, line: Buffer, overflowTail?: Buffer): ScanState | undefined {
  if (!state) {
    const header = !overflowTail && parseObject(line);
    if (!header || header.type !== "session" || typeof header.id !== "string" || !header.id) return undefined;
    return { id: header.id, cwd: text(header.cwd), parentSessionPath: text(header.parentSession) || undefined,
      createdMs: Date.parse(text(header.timestamp)) || 0, activityMs: 0, messageCount: 0, firstMessage: "" };
  }
  const isMessage = line.length >= MESSAGE_PREFIX.length && line.subarray(0, MESSAGE_PREFIX.length).equals(MESSAGE_PREFIX);
  const prefix = line.toString("utf8", 0, Math.min(line.length, PREFIX_BYTES));
  const type = isMessage ? "message" : ENTRY_TYPE.exec(prefix)?.[1];
  if (type === "session_info") {
    const entry = !overflowTail && parseObject(line);
    if (entry) state.name = text(entry.name).trim() || undefined;
  } else if (type === "message") {
    consumeMessage(state, line, prefix, isMessage, overflowTail);
  }
  return state;
}

function consumeMessage(state: ScanState, line: Buffer, prefix: string, canonical: boolean, overflowTail?: Buffer): void {
  const end = overflowTail ?? line;
  let last = end.length - 1;
  while (end[last] === 13 || end[last] === 32 || end[last] === 9) last--;
  if (end[last] !== 125) return;
  const role = MESSAGE_OPEN.exec(prefix);
  const fastTimestamp = role ? readMessageTimestamp(end) : undefined;
  const mustParse = !canonical || line.length <= 256 || !!role && fastTimestamp === undefined ||
    !state.firstMessage && role?.[1] === "user";
  const entry = !overflowTail && mustParse ? parseObject(line) : undefined;
  if (mustParse && !overflowTail && !entry) return;
  state.messageCount++;
  const message = entry && isObject(entry.message) ? entry.message : undefined;
  const actualRole = message?.role ?? role?.[1];
  if (actualRole !== "user" && actualRole !== "assistant") return;
  const timestamp = entry ? typeof message?.timestamp === "number" ? message.timestamp : Date.parse(text(entry.timestamp))
    : fastTimestamp ?? Date.parse(role ? ENTRY_TIMESTAMP.exec(prefix.slice(0, role.index))?.[1] ?? "" : "");
  if (Number.isFinite(timestamp)) state.activityMs = Math.max(state.activityMs, timestamp);
  if (!state.firstMessage && actualRole === "user") state.firstMessage = summarize(message?.content);
}

function readMessageTimestamp(end: Buffer): number | undefined {
  const tail = end.toString("utf8", Math.max(0, end.length - PREFIX_BYTES));
  const matches = tail.matchAll(MESSAGE_TIMESTAMP);
  const timestamp = matches.next().value?.[1];
  // diagnostics 等嵌套对象也可能带 timestamp；歧义时交给完整条目解析。
  return timestamp && matches.next().done ? Number(timestamp) : undefined;
}

function summarize(content: unknown): string {
  const value = Array.isArray(content) ? content.filter((part) => isObject(part) && part.type === "text")
    .map((part: Record<string, unknown>) => text(part.text)).join(" ") : text(content);
  return Array.from(value.trimStart().slice(0, 481)).slice(0, 240).join("");
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseObject(line: Buffer): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line.toString("utf8"));
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
