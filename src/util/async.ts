/**
 * 并发闸门：把"一次开 20 个"变成"最多同时 N 个"。
 *
 * 为什么需要：只读工具批量并行是好事，但没有上限时，一次 20 个 Read/Grep
 * 会同时打开 20 个文件句柄（Windows 上还可能撞杀软扫描），内存和句柄一起抖。
 * 顺序必须保持：结果按输入下标回填，调用方不感知调度。
 */
/** 稳定序列化：用于"同一调用"的判重，键顺序不同也算同一个。 */
export function stableKey(value: unknown): string {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const obj = v as Record<string, unknown>;
      return Object.keys(obj)
        .sort()
        .reduce<Record<string, unknown>>((acc, k) => {
          acc[k] = walk(obj[k]);
          return acc;
        }, Object.create(null));
    }
    return v;
  };
  return JSON.stringify(walk(value));
}

export async function mapWithLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  for await (const { index, value } of asCompleted(items, limit, fn)) results[index] = value;
  return results;
}

/** Stream completions while workers continue filling slots. Closing the
 * iterator stops new work and waits for already started mutations to settle. */
export async function* asCompleted<T, R>(
  items: T[], limit: number, run: (item: T, index: number) => Promise<R>,
): AsyncGenerator<{ item: T; index: number; value: R }> {
  const ready: { item: T; index: number; value: R }[] = [];
  let wake: (() => void) | undefined;
  let next = 0, delivered = 0, stopped = false;
  let failure: unknown;
  const worker = async () => {
    while (!stopped && next < items.length) {
      const index = next++;
      const item = items[index]!;
      try {
        ready.push({ item, index, value: await run(item, index) });
      } catch (err) {
        if (stopped) return;
        stopped = true;
        failure = err;
      }
      wake?.();
    }
  };
  const workers = Array.from({ length: Math.max(1, Math.min(limit || 1, items.length)) }, worker);
  try {
    while (delivered < items.length) {
      if (!ready.length && !stopped) await new Promise<void>(resolve => { wake = resolve; });
      wake = undefined;
      if (stopped) throw failure;
      yield ready.shift()!;
      delivered++;
    }
  } finally {
    stopped = true;
    await Promise.all(workers);
  }
}
