import { memoryPressure, positiveLimit } from "../sandbox/resources.ts";
import { isInside } from "../sandbox/paths.ts";

export interface AgentAccess { paths: string[]; write: boolean }

function overlaps(a: AgentAccess, b: AgentAccess) {
  return (a.write || b.write) && a.paths.some(p => b.paths.some(q => isInside(p, q) || isInside(q, p)));
}

type Kind = "ordinary" | "scan" | "write" | "network" | "shell" | "agent";

interface Request {
  owner: string;
  name: string;
  target?: string | null;
  agentAccess?: AgentAccess;
  background?: boolean;
  signal: AbortSignal;
}

function kindOf(request: Request): Kind {
  const { name } = request;
  if (name === "Agent") return "agent";
  if (name === "Edit" || name === "Write") return "write";
  if (name === "Glob" || name === "Grep") return "scan";
  if (name === "WebSearch" || name === "WebFetch" || name.startsWith("mcp__")) return "network";
  if (name === "Bash" && !request.background) return "shell";
  return "ordinary";
}

const SAMPLE_MS = 500;
const MAX_WAITING = 256;

/** Only change future admissions. A single slow tick should not throttle a whole session. */
export class ToolCapacity {
  readonly maximum: number;
  limit: number;
  private late = 0;
  private healthy = 0;

  constructor(maximum: number) {
    this.maximum = this.limit = maximum;
  }

  sample(lowMemory: boolean, lagMs: number): void {
    if (lowMemory) {
      this.limit = Math.min(this.limit, 2);
      this.late = this.healthy = 0;
    } else if (lagMs >= 100) {
      this.healthy = 0;
      if (++this.late >= 2) {
        this.limit = Math.max(1, Math.floor(this.limit / 2));
        this.late = 0;
      }
    } else {
      this.late = 0;
      if (++this.healthy >= 2) {
        this.limit = Math.min(this.maximum, this.limit + 1);
        this.healthy = 0;
      }
    }
  }
}

interface Entry {
  request: Request;
  kind: Kind;
  deadline: number;
  cleanup(): void;
  start(): void;
  fail(reason: string): void;
}

export class ToolQueueError extends Error {}

/** All query loops in this process share one pool, including child agents. */
export class ToolPool {
  private readonly capacity: ToolCapacity;
  private readonly waitMs: number;
  private readonly limits: Record<Kind, number>;
  private readonly running: Record<Kind, number> = { ordinary: 0, scan: 0, write: 0, network: 0, shell: 0, agent: 0 };
  private readonly targets = new Set<string>();
  private readonly ranges = new Set<Entry>();
  private readonly queues = new Map<string, Set<Entry>>();
  private lastOwner?: string;
  private active = 0;
  private waiting = 0;
  private timer?: NodeJS.Timeout;
  private nextSample = 0;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    const total = positiveLimit(env.HARNESS_MAX_PARALLEL_TOOLS, 8);
    this.capacity = new ToolCapacity(total);
    this.waitMs = Math.min(2_147_483_647, positiveLimit(env.HARNESS_TOOL_QUEUE_TIMEOUT_MS, 120_000));
    this.limits = { ordinary: total, scan: 2, write: 4, network: 4, shell: 2,
      agent: positiveLimit(env.HARNESS_MAX_SUBAGENTS, 2) };
  }

  run<T>(request: Request, work: (waitMs: number) => Promise<T>): Promise<T> {
    const { signal, owner } = request;
    const submitted = performance.now();
    return new Promise<T>((resolve, reject) => {
      const fail = (reason: string) => reject(new ToolQueueError(reason));
      const cancel = () => {
        if (this.remove(entry)) fail("工具排队已取消，未执行。");
      };
      if (signal.aborted) return fail("工具排队已取消，未执行。");
      let timeout: NodeJS.Timeout | undefined;
      const entry: Entry = {
        request, kind: kindOf(request), deadline: submitted + this.waitMs, fail,
        cleanup: () => {
          clearTimeout(timeout);
          signal.removeEventListener("abort", cancel);
        },
        start: () => {
          const waitMs = Math.floor(performance.now() - submitted);
          void Promise.resolve().then(() => work(waitMs)).finally(() => this.release(entry)).then(resolve, reject);
        },
      };
      const queue = this.queues.get(owner) ?? new Set<Entry>();
      queue.add(entry);
      this.queues.set(owner, queue);
      this.waiting++;
      this.pump();
      if (!queue.has(entry)) return;
      if (this.waiting > MAX_WAITING) {
        this.remove(entry);
        return fail("工具等待队列已满，未执行。");
      }
      signal.addEventListener("abort", cancel, { once: true });
      timeout = setTimeout(() => {
        if (this.remove(entry)) fail("工具排队超时，未执行。");
      }, this.waitMs);
    });
  }

  private remove(entry: Entry): boolean {
    const owner = entry.request.owner;
    const queue = this.queues.get(owner);
    if (!queue?.delete(entry)) return false;
    if (!queue.size) this.queues.delete(owner);
    this.waiting--;
    entry.cleanup();
    return true;
  }

  private next(): Entry | undefined {
    let fallback: Entry | undefined;
    for (const [owner, queue] of this.queues) {
      for (const entry of queue) {
        const { kind, request } = entry;
        // Delegation waits for a child query loop. Never hold its execution slot.
        if (kind !== "agent" && this.active >= this.capacity.limit) continue;
        if (this.running[kind] >= this.limits[kind]) continue;
        if (request.target && this.targets.has(request.target)) continue;
        const access = request.agentAccess;
        if (access && [...this.ranges].some(e => overlaps(access, e.request.agentAccess!))) continue;
        if (owner !== this.lastOwner) return entry;
        fallback = entry;
        break;
      }
    }
    return fallback;
  }

  private pump(): void {
    if (!this.timer && (this.waiting || this.active)) {
      const now = performance.now();
      if (now >= this.nextSample) {
        this.capacity.sample(Boolean(memoryPressure()), 0);
        this.nextSample = now + SAMPLE_MS;
      }
      this.timer = setTimeout(() => {
        this.timer = undefined;
        const tick = performance.now();
        this.capacity.sample(Boolean(memoryPressure()), tick - this.nextSample);
        this.nextSample = tick + SAMPLE_MS;
        this.pump();
      }, Math.max(1, Math.ceil(this.nextSample - now)));
      this.timer.unref();
    }
    let entry: Entry | undefined;
    while ((entry = this.next())) {
      this.remove(entry);
      if (performance.now() >= entry.deadline) {
        entry.fail("工具排队超时，未执行。");
        continue;
      }
      // Rotate owners on admission, skipping blocked categories within each queue.
      const { owner, target } = entry.request;
      const rest = this.queues.get(owner);
      if (rest) {
        this.queues.delete(owner);
        this.queues.set(owner, rest);
      }
      this.lastOwner = owner;
      if (target) this.targets.add(target);
      if (entry.request.agentAccess) this.ranges.add(entry);
      if (entry.kind !== "agent") this.active++;
      this.running[entry.kind]++;
      entry.start();
    }
  }

  private release(entry: Entry): void {
    const { kind, request } = entry;
    this.ranges.delete(entry);
    if (request.target) this.targets.delete(request.target);
    if (kind !== "agent") this.active--;
    this.running[kind]--;
    this.pump();
    if (!this.active && !this.running.agent) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.lastOwner = undefined;
    }
  }
}

export const toolPool = new ToolPool();
