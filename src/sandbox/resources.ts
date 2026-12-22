import os from "node:os";

const MiB = 1024 * 1024;

export function positiveLimit(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

/** A start-time pressure check, not a reservation or a replacement for the OS limits. */
export function memoryPressure(): string | undefined {
  const configured = process.env.HARNESS_MIN_FREE_MEMORY_MB?.trim();
  if (configured === "0") return;
  const total = os.totalmem() / MiB;
  // The default 1 GiB floor would permanently block small development VMs.
  const defaultMb = Math.ceil(Math.min(total / 4, Math.max(1024, total / 10)));
  const threshold = positiveLimit(configured, defaultMb);
  const free = Math.floor(os.freemem() / MiB);
  if (free < threshold) return "可用内存 " + free + " MiB，低于启动阈值 " + threshold + " MiB";
}
