export interface TurnTicket {
  queued: boolean;
  ready: Promise<boolean>;
}

/** 一个服务实例内的会话回合共享名额。排队的回合不启动模型，也不写入会话。 */
export class TurnQueue {
  private readonly limit: number;
  private active = 0;
  private queuedBytes = 0;
  private readonly waiting = new Map<AbortSignal, () => void>();

  constructor(limit = Number(process.env.HARNESS_MAX_CONCURRENT_TURNS)) {
    this.limit = Number.isSafeInteger(limit) && limit > 0 ? limit : 3;
  }

  /** 同步预留名额，避免 HTTP 已返回接受之后才发现队列已满。 */
  reserve(signal: AbortSignal, bytes: number): TurnTicket | null {
    if (signal.aborted || this.waiting.has(signal)) return null;
    if (this.active < this.limit) {
      this.active++;
      return { queued: false, ready: Promise.resolve(true) };
    }
    if (this.waiting.size >= 32 || this.queuedBytes + bytes > 64 * 1024 * 1024) return null;
    this.queuedBytes += bytes;
    const ready = new Promise<boolean>((resolve) => {
      const finish = (granted: boolean) => {
        this.waiting.delete(signal);
        this.queuedBytes -= bytes;
        signal.removeEventListener("abort", cancel);
        resolve(granted);
      };
      const cancel = () => finish(false);
      this.waiting.set(signal, () => finish(true));
      signal.addEventListener("abort", cancel, { once: true });
    });
    return { queued: true, ready };
  }

  release(): void {
    // 将名额直接交给队首，新请求不能抢走刚释放的名额。
    const next = this.waiting.values().next().value;
    if (next) next();
    else this.active--;
  }
}
