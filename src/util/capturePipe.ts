import type { Readable } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { LineMask } from "./redact.ts";

const MAX_LINE = 10 * 1024 * 1024;

export interface OutputSink {
  write(text: string): Promise<void>;
  incomplete(): void;
}

/** Descendants may inherit the launcher's pipes. Give pending bytes time to
 * drain after exit, without letting those descendants hold a job slot forever. */
export function boundPipeDrain(child: ChildProcess, sink: OutputSink): void {
  child.once("exit", () => {
    const timer = setTimeout(() => {
      for (const pipe of [child.stdout, child.stderr]) {
        if (pipe && !pipe.readableEnded && !pipe.destroyed) {
          sink.incomplete();
          pipe.destroy();
        }
      }
    }, 2_000);
    timer.unref();
    child.once("close", () => clearTimeout(timer));
  });
}

/** Decode UTF-8 and mask complete lines before either the preview or disk sees
 * them. Keep separate masking state for stdout and stderr. Await disk writes
 * so that a slow disk applies backpressure instead of retaining the whole log. */
export async function capturePipe(
  pipe: Readable | null, stderr: boolean, preview: (chunk: Buffer) => void, sink?: OutputSink,
): Promise<void> {
  if (!pipe) return;
  if (!sink) {
    pipe.on("data", preview);
    return;
  }
  const mask = new LineMask();
  const pieces: string[] = [];
  let length = 0, discard = false;
  const flush = async (text: string) => {
    if (!text) return;
    for (let start = 0; start < text.length;) {
      let end = Math.min(text.length, start + 16_384);
      if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end]!)) end--;
      preview(Buffer.from(text.slice(start, end)));
      start = end;
    }
    await sink.write(stderr ? text.replace(/^(?=.)/gm, "[stderr] ") : text);
  };
  try {
    pipe.setEncoding("utf8");
    for await (const chunk of pipe) {
      if (discard) continue;
      const lines = (chunk as string).split("\n");
      const tail = lines.pop()!;
      let batch = "";
      for (const line of lines) {
        if (length + line.length > MAX_LINE) { discard = true; break; }
        const whole = pieces.length ? pieces.join("") + line : line;
        pieces.length = length = 0;
        batch += mask.apply(whole.replace(/\r$/, "")) + "\n";
      }
      await flush(batch);
      if (tail && !discard) {
        pieces.push(tail);
        length += tail.length;
        discard = length > MAX_LINE;
      }
      // Do not emit a fragment that may be inside a quoted secret.
      if (discard) {
        pieces.length = 0;
        sink.incomplete();
        await flush("[oversized output line, remaining stream omitted]\n");
      }
    }
    if (pieces.length) await flush(mask.apply(pieces.join("")) + "\n");
  } catch {
    sink.incomplete();
    pipe.resume();
  }
}
