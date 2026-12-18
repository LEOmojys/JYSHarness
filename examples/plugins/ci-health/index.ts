/**
 * ci-health —— CI 运行记录健康度报告（零依赖，process 隔离，只读）。
 *
 *   /ci-health                        统计全部流水线
 *   /ci-health <精确流水线名称>        只统计这一条流水线
 *
 * 数据源固定为 <workspaceRoot>/ci-runs.ndjson，每行一条 JSON：
 *   {"pipeline":"build","status":"passed","durationMs":1234}
 *
 * 为什么这样实现：
 *   - **流式**读文件。整文件读入内存既浪费又会被超大文件拖死，所以按 chunk 扫字节、
 *     只在拼出一条完整行时才 decode —— 中文跨 chunk 被切断也不会乱码。
 *   - **巨型行**（> 64KiB 字节）不能攒 Buffer，只记一次 invalid，然后一直丢到下一个 \n。
 *     注意"一次"：溢出发生在行中间，后续 chunk 还在同一行里，不能重复计数。
 *   - **p95 用整数算 rank**（95*n/100 再 ceil）。写成 0.95*n 会踩浮点：
 *     n=20 时 0.95*20 = 19.000000000000004，ceil 成 20，答案就错成最大值。
 *   - 只依赖 node:fs / node:path，不起定时器、不联网、不写文件。
 */

import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";

/** 固定文件名：调用方不能传路径，避免把工作区读穿。 */
const FILE_NAME = "ci-runs.ndjson";
/** 单行上限（UTF-8 字节），含行尾的 \r。 */
const MAX_LINE_BYTES = 64 * 1024;
/** 文件预算。 */
const MAX_FILE_BYTES = 64 * 1024 * 1024;
/** 流水线名称最大字符数（按 code point 数）。 */
const MAX_PIPELINE_CHARS = 128;
/** 同时最多几个扫描。 */
const MAX_CONCURRENT_SCANS = 2;
/** topFailures 最多几项。 */
const MAX_TOP_FAILURES = 5;
const P95_PERCENT = 95;
const NL = 0x0a; // Buffer.indexOf 要数字，不能给 "\n"
const EMPTY_LINE = Buffer.alloc(0);

function isMissingError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR";
}

/**
 * 一条记录是否合法。
 *
 * 只有三个字段参与判定，多余字段一律忽略（NDJSON 里加时间戳、runId 很常见，不该算坏记录）：
 *   pipeline   非空字符串，≤ 128 字符
 *   status     只允许 "passed" / "failed"
 *   durationMs 有限非负数字
 */
function parseRecord(text: string): { pipeline: string; status: string; durationMs: number } | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;

  const pipeline = rec.pipeline;
  if (typeof pipeline !== "string" || pipeline.trim() === "") return null;
  // 先比 UTF-16 长度：绝大多数名称在这一步就过了，不用为每条记录摊开成 code point 数组。
  if (pipeline.length > MAX_PIPELINE_CHARS && Array.from(pipeline).length > MAX_PIPELINE_CHARS) return null;

  const status = rec.status;
  if (status !== "passed" && status !== "failed") return null;

  const durationMs = rec.durationMs;
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return null;

  return { pipeline, status, durationMs };
}

/** 精确 nearest rank：升序排列后取第 ceil(95*n/100) 个（1-based）。空数据为 null。 */
function nearestRank95(sorted: number[]): number | null {
  const n = sorted.length;
  if (n === 0) return null;
  const rank = Math.ceil((P95_PERCENT * n) / 100);
  return sorted[rank - 1];
}

function compareName(a: string, b: string): number {
  // 用码元比较而不是 localeCompare：结果只取决于数据，不取决于机器 locale。
  return a < b ? -1 : a > b ? 1 : 0;
}

type ScanOutcome =
  | { ok: true; total: number; failed: number; invalid: number; p95Ms: number | null; topFailures: { pipeline: string; failed: number }[] }
  | { ok: false; code: "MISSING" | "TOO_LARGE" | "IO_ERROR" | "ABORTED" };

/**
 * 流式扫描 ci-runs.ndjson。
 *
 * filter 非空时按**精确名称**过滤：total/failed/p95Ms/topFailures 只算命中记录，
 * 而 invalid 统计的是文件里所有坏行 —— 坏行往往连 pipeline 都解析不出来，
 * 按流水线归属本来就不成立，所以它在过滤之前就计数。
 */
async function scanFile(filePath: string, filter: string, signal?: AbortSignal): Promise<ScanOutcome> {
  let info;
  try {
    info = await stat(filePath);
  } catch (err) {
    return { ok: false, code: isMissingError(err) ? "MISSING" : "IO_ERROR" };
  }
  if (!info.isFile()) return { ok: false, code: "MISSING" };
  if (info.size > MAX_FILE_BYTES) return { ok: false, code: "TOO_LARGE" };

  const durations: number[] = [];
  const failures = new Map<string, number>();
  let total = 0;
  let failed = 0;
  let invalid = 0;

  let bytesRead = 0;
  let lineNo = 0;
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let skipping = false;

  const consumeLine = (line: Buffer): void => {
    lineNo++;
    let text = line.toString("utf8");
    // 文件开头可能有 BOM；只处理第一行，别的地方出现它就是脏数据。
    if (lineNo === 1 && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    if (text.trim() === "") return; // 空行 / 纯空白行：跳过，不算记录也不算坏行

    const record = parseRecord(text);
    if (!record) {
      invalid++;
      return;
    }
    if (filter !== "" && record.pipeline !== filter) return; // 过滤：不计入任何统计

    total++;
    durations.push(record.durationMs);
    if (record.status === "failed") {
      failed++;
      failures.set(record.pipeline, (failures.get(record.pipeline) ?? 0) + 1);
    }
  };

  const stream = createReadStream(filePath, { highWaterMark: MAX_LINE_BYTES });
  try {
    for await (const chunk of stream) {
      bytesRead += chunk.length;
      // 文件在 stat 之后长大了：读取途中也要守住预算，不然 TOO_LARGE 就形同虚设。
      if (bytesRead > MAX_FILE_BYTES) return { ok: false, code: "TOO_LARGE" };
      if (signal?.aborted) return { ok: false, code: "ABORTED" };

      let start = 0;
      for (;;) {
        const nl = chunk.indexOf(NL, start);
        const end = nl === -1 ? chunk.length : nl;
        if (!skipping) {
          const size = end - start;
          if (pendingBytes + size > MAX_LINE_BYTES) {
            // 巨型行：只在这里计一次 invalid，已缓冲的片段全部丢掉，进入跳过模式。
            invalid++;
            pending = [];
            pendingBytes = 0;
            skipping = true;
          } else if (size > 0) {
            pending.push(chunk.subarray(start, end));
            pendingBytes += size;
          }
        }
        if (nl === -1) break; // 行还没结束，剩下的留到下一个 chunk
        if (!skipping) consumeLine(pendingBytes > 0 ? Buffer.concat(pending, pendingBytes) : EMPTY_LINE);
        pending = [];
        pendingBytes = 0;
        skipping = false;
        start = nl + 1;
        if (start >= chunk.length) break;
      }
    }
  } catch (err) {
    if (isMissingError(err)) return { ok: false, code: "MISSING" };
    return { ok: false, code: bytesRead > MAX_FILE_BYTES ? "TOO_LARGE" : "IO_ERROR" };
  }

  // 末行没有换行符：收尾。若仍在 skipping，那行已经计过 invalid，不能再算一次。
  if (pendingBytes > 0 && !skipping) consumeLine(Buffer.concat(pending, pendingBytes));

  durations.sort((a, b) => a - b);
  const topFailures = [...failures.entries()]
    .map(([pipeline, count]) => ({ pipeline, failed: count }))
    .sort((a, b) => b.failed - a.failed || compareName(a.pipeline, b.pipeline))
    .slice(0, MAX_TOP_FAILURES);

  return { ok: true, total, failed, invalid, p95Ms: nearestRank95(durations), topFailures };
}

/** "/ci-health build #12" → "build #12"；带引号也认，空参数 = 不过滤。 */
function normalizeFilter(raw: unknown): string {
  let text = String(raw ?? "").trim();
  if (text.length >= 2) {
    const first = text[0];
    const last = text[text.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) text = text.slice(1, -1);
  }
  return text;
}

export function activate(api) {
  let activeScans = 0;

  api.registerCommand({
    name: "/ci-health",
    description: "汇总 <workspace>/ci-runs.ndjson 的 CI 健康度：total/failed/invalid/p95Ms/topFailures；可带一个精确流水线名称",
    async run(args, ctx) {
      const workspaceRoot = ctx?.workspaceRoot || api.workspaceRoot;
      const filter = normalizeFilter(args);

      // 单线程，检查与自增之间没有 await，天然原子。
      if (activeScans >= MAX_CONCURRENT_SCANS) return JSON.stringify({ error: "BUSY" });
      activeScans++;
      try {
        const outcome = await scanFile(path.join(workspaceRoot, FILE_NAME), filter, ctx?.signal);
        if (!outcome.ok) return JSON.stringify({ error: outcome.code });
        return JSON.stringify({
          total: outcome.total,
          failed: outcome.failed,
          invalid: outcome.invalid,
          p95Ms: outcome.p95Ms,
          topFailures: outcome.topFailures,
        });
      } catch {
        return JSON.stringify({ error: "IO_ERROR" });
      } finally {
        activeScans--;
      }
    },
  });
}
