/**
 * Read 工具的跨轮缓存。
 *
 * 为什么值得做：长会话里模型会把同一份文件读三遍（先看、改完再看、报错再确认），
 * 每次都是几百到几千 token。缓存把重复的读变成零成本。
 *
 * Read 同时比较文件身份和变更时间，覆盖原子替换后大小和修改时间相同的情况。
 */
const MAX_ENTRIES = 32;
const MAX_BYTES = 8 * 1024 * 1024;

export function fileVersion(s: import("node:fs").Stats): string {
  // On Windows the sandbox temporarily updates inherited ACLs on each shell
  // invocation. This changes ctime even when no byte in the file changed.
  const identityTime = process.platform === "win32" ? s.birthtimeMs : s.ctimeMs;
  return [s.dev, s.ino, identityTime, s.mtimeMs, s.size].join(":");
}

export interface ReadCacheEntry {
  path: string;
  offset: number;
  limit: number;
  mtimeMs: number;
  version?: string;
  size: number;
  total?: number;
  column?: number;
  maxPage?: number;
  next?: { offset:number; column:number };
  content: string;
  at: number;
}

const cache = new Map<string, ReadCacheEntry>();
let bytes = 0;

function keyOf(p: string, offset: number, limit: number, column = 1, maxPage = 0): string {
  return p + "|" + offset + "|" + limit + "|" + column + "|" + maxPage;
}

export function lookupRead(
  p: string,
  offset: number,
  limit: number,
  mtimeMs: number,
  size: number,
  column = 1,
  maxPage = 0,
  version?: string,
): ReadCacheEntry | null {
  const key = keyOf(p, offset, limit, column, maxPage);
  const hit = cache.get(key);
  if (!hit) return null;
  // 文件被改过（或替换成同尺寸的新文件）就重新读
  if (hit.mtimeMs !== mtimeMs || hit.size !== size || hit.version !== version) {
    cache.delete(key);
    bytes -= hit.content.length;
    return null;
  }
  // 命中即刷新 LRU 顺序
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

export function storeRead(entry: Omit<ReadCacheEntry, "at">): void {
  const key = keyOf(entry.path, entry.offset, entry.limit, entry.column, entry.maxPage);
  const previous = cache.get(key);
  if (previous) bytes -= previous.content.length;
  cache.set(key, { ...entry, at: Date.now() });
  bytes += entry.content.length;
  // 淘汰最旧（Map 的插入顺序就是 LRU 顺序）
  while ((cache.size > MAX_ENTRIES || bytes > MAX_BYTES) && cache.size > 1) {
    const oldest = cache.keys().next().value as string | undefined;
    if (!oldest) break;
    const dropped = cache.get(oldest);
    cache.delete(oldest);
    if (dropped) bytes -= dropped.content.length;
  }
}

export function clearReadCache(): void {
  cache.clear();
  bytes = 0;
}

export function readCacheStats(): { entries: number; bytes: number } {
  return { entries: cache.size, bytes };
}
