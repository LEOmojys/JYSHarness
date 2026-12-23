import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { lstat, mkdir, open, readdir, rename, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { configHome } from "../core/configStore.ts";
import { realResolve } from "../sandbox/paths.ts";

const MiB = 1024 * 1024;
const defaults = { file: 10 * MiB, session: 100 * MiB, total: 1024 * MiB, ttl: 86_400_000 };
const stored = /^([a-f0-9]{64})\.(result_[a-f0-9]{32})(?:_partial)?\.(log|part)$/;
const digest = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 32);
const canonical = (p: string) => process.platform === "win32" ? realResolve(p).toLowerCase() : realResolve(p);

// Serialize publication and eviction, never the running commands or their output streams.
let maintenance = Promise.resolve();
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const next = maintenance.then(work);
  maintenance = next.then(() => {}, () => {});
  return next;
}

export interface ResultRef {
  id: string;
  chars: number;
  lines: number;
  partial: boolean;
}

/** Private host cache. Neither paths nor caller-supplied filenames cross the tool interface. */
export class ResultArchive {
  private readonly dir: string;
  private readonly owner: string;
  private readonly scope: string;
  private readonly limits: typeof defaults;
  private generation = 0;
  private clearing = Promise.resolve();

  constructor(sessionDir: string, sessionId: string, root: string, limits: Partial<typeof defaults> = {}) {
    this.dir = path.join(configHome(), "tool-results");
    this.owner = digest(JSON.stringify([canonical(sessionDir), sessionId]));
    this.scope = this.owner + digest(canonical(root));
    this.limits = { ...defaults, ...limits };
  }

  private async directory(create = false) {
    if (create) await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const info = await lstat(this.dir);
    if (!info.isDirectory() || info.isSymbolicLink()) throw Error("Invalid result cache directory");
  }

  private async sweep(incoming = 0, clear = false) {
    await this.directory();
    const entries: { file: string; size: number; used: number; mine: boolean }[] = [];
    let total = 0, session = 0;
    for (const name of await readdir(this.dir)) {
      const match = stored.exec(name);
      if (!match) continue;
      const file = path.join(this.dir, name);
      const info = await lstat(file).catch(() => undefined);
      if (!info?.isFile() || info.nlink !== 1) continue;
      const mine = name.startsWith(this.owner);
      if ((clear && mine) || Date.now() - info.mtimeMs >= this.limits.ttl) {
        if (await unlink(file).then(() => true, () => false)) continue;
      }
      if (match[3] === "part") continue;
      total += info.size;
      if (mine) session += info.size;
      entries.push({ file, size: info.size, used: info.atimeMs, mine });
    }
    entries.sort((a, b) => a.used - b.used);
    for (const local of [true, false]) {
      for (const entry of entries) {
        if ((local ? session : total) + incoming <= (local ? this.limits.session : this.limits.total)) break;
        if (!entry.size || (local && !entry.mine)) continue;
        await unlink(entry.file);
        total -= entry.size;
        if (entry.mine) session -= entry.size;
        entry.size = 0;
      }
    }
  }

  clear(): Promise<void> {
    this.generation++;
    this.clearing = serialized(() => this.sweep(0, true)).catch(() => {});
    return this.clearing;
  }

  /** Accept masked chunks only. Wait for writes before consuming the next pipe chunk. */
  capture(threshold = 20_000) {
    const generation = this.generation;
    const id = "result_" + randomUUID().replaceAll("-", "");
    const base = path.join(this.dir, this.scope + "." + id);
    const tmp = base + ".part";
    const cap = Math.min(this.limits.file, this.limits.session, this.limits.total);
    let small = "", bytes = 0, chars = 0, lines = 0;
    let partial = false, failed = false, endsInNewline = false, incomplete = false;
    let handle: FileHandle | undefined;
    let pending = Promise.resolve();
    const append = async (text: string) => {
      if (failed || partial || !text || generation !== this.generation) return;
      if (!handle && !incomplete && small.length + text.length <= threshold) {
        small += text;
        return;
      }
      if (!handle) {
        await this.clearing;
        if (generation !== this.generation) return;
        await this.directory(true);
        handle = await open(tmp, "wx", 0o600);
        text = small + text;
        small = "";
      }
      // Never copy an arbitrarily large plugin response into a second buffer.
      const remaining = cap - bytes;
      if (text.length > remaining) {
        let end = remaining;
        if (end && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
        text = text.slice(0, end);
        partial = true;
      }
      const raw = Buffer.from(text);
      let n = raw.length;
      if (bytes + n > cap) {
        n = cap - bytes;
        while (n > 0 && (raw[n]! & 0xc0) === 0x80) n--;
        partial = true;
        text = raw.toString("utf8", 0, n);
      }
      if (!n) return;
      await handle.writeFile(raw.subarray(0, n));
      bytes += n;
      chars += text.length;
      for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
      endsInNewline = text.endsWith("\n");
    };
    return {
      write(text: string) {
        pending = pending.then(() => append(text)).catch(() => { failed = true; });
        return pending;
      },
      incomplete() { incomplete = true; },
      finish: async (finalThreshold = threshold): Promise<ResultRef | undefined> => {
        await pending;
        if (!handle && small.length > finalThreshold) {
          threshold = finalThreshold;
          const text = small;
          small = "";
          await append(text).catch(() => { failed = true; });
        }
        if (incomplete && !handle && small) {
          await append("\n[Output incomplete]\n").catch(() => { failed = true; });
        }
        partial ||= incomplete;
        if (!handle) return;
        try {
          await handle.close();
          if (failed || !bytes || generation !== this.generation) return;
          const resultId = id + (partial ? "_partial" : "");
          return await serialized(async () => {
            await this.sweep(bytes);
            if (generation !== this.generation) return;
            await rename(tmp, base + (partial ? "_partial" : "") + ".log");
            return { id: resultId, chars, lines: lines + Number(!endsInNewline), partial };
          });
        } catch { return; }
        finally { await unlink(tmp).catch(() => {}); }
      },
    };
  }

  read(id: string, signal: AbortSignal) {
    return this.withFile(id, signal, async (handle, info) => ({
      text: await handle.readFile({ encoding: "utf8", signal }), time: info.mtime.toISOString(),
    }));
  }

  /** Visit masked UTF-8 chunks without loading a whole log. Stop when the visitor has enough evidence. */
  async scan(id: string, signal: AbortSignal, visit: (chunk: string) => boolean) {
    return this.withFile(id, signal, async (handle, info) => {
      const buffer = Buffer.allocUnsafe(64 * 1024);
      const decoder = new StringDecoder("utf8");
      for (let offset = 0; offset < info.size;) {
        signal.throwIfAborted();
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, info.size - offset), offset);
        if (!bytesRead) return false;
        offset += bytesRead;
        if (!visit(decoder.write(buffer.subarray(0, bytesRead)))) return true;
      }
      visit(decoder.end() + "\n");
      return true;
    });
  }

  private async withFile<T>(id: string, signal: AbortSignal,
    consume: (handle: FileHandle, info: { size: number; mtime: Date }) => Promise<T>): Promise<T | undefined> {
    if (!/^result_[a-f0-9]{32}(?:_partial)?$/.test(id)) return;
    const generation = this.generation;
    const file = path.join(this.dir, this.scope + "." + id + ".log");
    try {
      await this.clearing;
      if (signal.aborted || generation !== this.generation) return;
      await this.directory();
      const before = await lstat(file);
      if (!before.isFile() || before.nlink !== 1 || before.size > this.limits.file) return;
      if (Date.now() - before.mtimeMs >= this.limits.ttl) {
        await unlink(file).catch(() => {});
        return;
      }
      const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const info = await handle.stat();
        if (info.dev !== before.dev || info.ino !== before.ino || info.nlink !== 1 || info.size !== before.size) return;
        const value = await consume(handle, info);
        await handle.utimes(new Date(), info.mtime).catch(() => {});
        if (generation !== this.generation || signal.aborted) return;
        return value;
      } finally { await handle.close(); }
    } catch { return; }
  }
}
