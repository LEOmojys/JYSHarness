import { memoryPressure, positiveLimit } from "../sandbox/resources.ts";

interface Entry {
  owner: object;
  launch(): Promise<void>;
  waiting(reason: string): void;
  fail(message: string, resourceBlocked: boolean): void;
}

/** One pool per Harness process. A full session must not block another session. */
export class BackgroundPool {
  private readonly perSession: number;
  private readonly total: number;
  private readonly waitMs: number;
  private active = 0;
  private counts = new Map<object, number>();
  private queue = new Map<Entry, number>();
  private timer?: NodeJS.Timeout;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.perSession = positiveLimit(env.HARNESS_MAX_SESSION_JOBS, 3);
    this.total = positiveLimit(env.HARNESS_MAX_BACKGROUND_JOBS, 6);
    this.waitMs = positiveLimit(env.HARNESS_JOB_QUEUE_TIMEOUT_MS, 30_000);
  }

  submit(entry: Entry): () => void {
    // Recheck older requests before admitting newcomers, including after memory recovers.
    this.pump();
    const reason = this.blocked(entry);
    if (!reason) this.launch(entry);
    else if (this.queue.size >= 32) entry.fail("后台等待队列已满（32 项），请先查询或取消已有任务。", true);
    else {
      this.queue.set(entry, performance.now() + this.waitMs);
      entry.waiting(reason);
      this.schedule();
    }
    return () => {
      if (this.queue.delete(entry)) this.schedule();
    };
  }

  /** A running foreground command cannot be queued. Reserve now or leave it alone. */
  adopt(owner: object, cleanup: Promise<void>): string | undefined {
    this.pump();
    const reason = this.blocked({ owner });
    if (reason) return reason;
    const release = this.claim(owner);
    void cleanup.then(release, release);
  }

  private blocked(entry: Pick<Entry, "owner">): string | undefined {
    if ((this.counts.get(entry.owner) ?? 0) >= this.perSession) return "会话后台任务已达上限 " + this.perSession;
    if (this.active >= this.total) return "进程后台任务已达上限 " + this.total;
    return memoryPressure();
  }

  private claim(owner: object) {
    // No await between checking capacity, claiming it, and spawning the child.
    this.active++;
    this.counts.set(owner, (this.counts.get(owner) ?? 0) + 1);
    return () => {
      this.active--;
      const left = this.counts.get(owner)! - 1;
      if (left) this.counts.set(owner, left);
      else this.counts.delete(owner);
      queueMicrotask(() => this.pump());
    };
  }

  private launch(entry: Entry): void {
    const release = this.claim(entry.owner);
    const failed = (err: unknown) => {
      release();
      entry.fail(err instanceof Error ? err.message : String(err), false);
    };
    try {
      void entry.launch().then(release, failed);
    } catch (err) {
      failed(err);
    }
  }

  private pump(): void {
    for (const [entry, deadline] of this.queue) {
      if (performance.now() >= deadline) {
        this.queue.delete(entry);
        entry.fail("后台排队超时（" + this.waitMs + " ms），命令未执行。", true);
        continue;
      }
      const reason = this.blocked(entry);
      if (reason) entry.waiting(reason);
      else {
        this.queue.delete(entry);
        this.launch(entry);
      }
    }
    this.schedule();
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (!this.queue.size) return;
    const remaining = Math.min(...this.queue.values()) - performance.now();
    this.timer = setTimeout(() => this.pump(), Math.max(1, Math.min(1000, Math.ceil(remaining))));
  }
}

export const backgroundPool = new BackgroundPool();
