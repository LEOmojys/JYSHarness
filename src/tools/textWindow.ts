import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { LineMask } from "../util/redact.ts";

export const STREAM_BYTES = 2_000_000;
const MAX_LINE = 32 * 1024 * 1024;
export const MAX_PAGE = 48_000;

type Batch = { lines: string[]; total?: number };
async function* batches(file:string, size:number, signal: AbortSignal): AsyncGenerator<Batch> {
  signal?.throwIfAborted();
  if (size <= STREAM_BYTES) {
    const raw = await readFile(file, { encoding:"utf8", signal });
    if (raw.includes("\0")) throw new Error("Binary file");
    const lines = raw.replace(/^\uFEFF/, "").split("\n");
    yield { lines, total: lines.length };
    return;
  }
  const stream = createReadStream(file, { encoding:"utf8", highWaterMark:64*1024, signal });
  const parts: string[] = [];
  let length = 0, first = true, count = 0;
  for await (const data of stream) {
    const chunk = first ? (data as string).replace(/^\uFEFF/, "") : data as string;
    first = false;
    if (chunk.includes("\0")) throw new Error("Binary file");
    const lines = chunk.split("\n");
    const pending = lines.pop()!;
    if (lines.length) {
      if (length + lines[0].length > MAX_LINE) throw new Error("Line exceeds 32 Mi characters");
      if (parts.length) lines[0] = parts.join("") + lines[0];
      parts.length = length = 0;
      count += lines.length;
      yield { lines };
    }
    if (pending) {
      parts.push(pending);
      length += pending.length;
      if (length > MAX_LINE) throw new Error("Line exceeds 32 Mi characters");
    }
  }
  yield { lines: [parts.join("")], total: count + 1 };
}

const stripCR = (line: string) => line.endsWith("\r") ? line.slice(0,-1) : line;
function boundary(text: string, pos: number) {
  const cp = text.charCodeAt(pos);
  return cp >= 0xdc00 && cp <= 0xdfff ? pos - 1 : pos;
}

export async function readPage(file:string, size:number, offset:number, limit:number, column:number, signal:AbortSignal, maxPage = MAX_PAGE) {
  const mask = new LineMask();
  const budget = limit ? maxPage : Math.min(maxPage, 8_000);
  const rows: string[] = [];
  let lineNo = 0, chars = 0, total: number | undefined, next: {offset:number;column:number}|undefined;
  outer: for await (const batch of batches(file,size,signal)) {
    total = batch.total;
    for (const raw of batch.lines) {
      lineNo++;
      if (rows.length >= (limit || 2000)) {
        next = {offset: lineNo,column:1};
        break outer;
      }
      const text = mask.apply(stripCR(raw));
      if (lineNo < offset) continue;
      const start = lineNo === offset ? boundary(text,Math.min(text.length,column-1)) : 0;
      const prefix = lineNo + "\t";
      if (rows.length && chars + prefix.length + text.length > budget) {
        next = {offset:lineNo,column:1};
        break outer;
      }
      // Keep ordinary source lines whole, including moderately long lines.
      const end = boundary(text,Math.min(text.length,start + (limit ? maxPage : Math.min(maxPage,16_000))));
      const row = prefix + text.slice(start,end);
      rows.push(row);
      chars += row.length + 1;
      if (end < text.length) {
        next = {offset:lineNo,column:end+1};
        break outer;
      }
    }
  }
  const hint = next ? "\n(truncated; continue with offset=" + next.offset +
    (next.column > 1 ? ", column=" + next.column : "") + ")" : "";
  const header = '<file path="' + file + '" lines=' + offset + "-" + (offset+rows.length-1) +
    (total === undefined ? "" : " of " + total) + ">";
  const content = rows.length ? header + "\n" + rows.join("\n") + "\n</file>" + hint :
    "End of file (" + lineNo + " lines).";
  return {content,total,next};
}

function excerpt(text:string, index:number, width:number) {
  if (text.length <= width) return text;
  const start = boundary(text, Math.max(0, Math.min(index - 80, text.length - width)));
  const end = boundary(text,start+width);
  return (start ? "... " : "") + text.slice(start,end) +
    " [line shortened; Read column=" + (start+1) + "]";
}

export async function searchText(file:string, size:number, re:RegExp, max:number, context:number, signal:AbortSignal) {
  const mask = new LineMask();
  const hits: string[] = [], shown: string[] = [], before: string[] = [];
  let lineNo = 0, last = 0, through = 0, chars = 0, incomplete = false;
  const show = (n:number, row:string) => {
    if (n <= last || incomplete) return;
    if (chars + row.length > 13_900) { incomplete = true; return; }
    if (last && n > last+1) shown.push("...");
    shown.push(row);
    chars += row.length+1;
    last = n;
  };
  outer: for await (const batch of batches(file,size,signal)) {
    for (const raw of batch.lines) {
      const text = mask.apply(stripCR(raw));
      lineNo++;
      const match = hits.length < max ? re.exec(text) : null;
      if (match) {
        hits.push(lineNo + ": " + excerpt(text,match.index,240));
        if (context) {
          for (let j=0;j<before.length;j++) show(lineNo-before.length+j,before[j]);
          through = lineNo + context;
        }
      }
      if (context) {
        const row = lineNo + "\t" + excerpt(text,match?.index ?? 0,400);
        if (lineNo <= through) show(lineNo,row);
        before.push(row);
        if (before.length>context) before.shift();
      }
      if (hits.length >= max && lineNo >= through) break outer;
    }
  }
  return { hits, shown, incomplete };
}
