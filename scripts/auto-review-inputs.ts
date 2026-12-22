import { existsSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import type { Sample } from "./review-cases.ts";
import { loadSettings } from "../src/core/config.ts";
import { createProvider, type ModelProvider } from "../src/providers/index.ts";
import { getText, type Usage } from "../src/core/types.ts";
import { MockProvider } from "../src/providers/mock.ts";

export const dir = "bench/reports/conflict-review-auto/";
export const read = (file: string) => JSON.parse(readFileSync(file + ".json", "utf8"));
const earlier = "bench/reports/conflict-review-behavior/";
// 合并之前两侧对应文件的提交说明。没有原始对话，不用合并后的候选或变异作为生成提示。
export const tasks: Record<string, string[]> = {
  "3e0954db": ["Improved FormData support; (#4448)", "Separate responsibility between transformRequest and toFormData"],
  "0445d6c3": ["Fixing #385 - Keep defaults local to instance", "allowing default method for an instance"],
  "2f8086e8": ["bump dependency versions", "Pin Werkzeug < 1.0 for 0.12 (#3497)"],
  "239f22cc": [
    "Remove deprecated variadic listen (#4900)",
    "refactor: deprecate Reply#getResponseTime() in favour of Reply#elapsedTime (#5263)",
  ],
  fe32e740: ["Feature/better error management (#1168)", "Enable nested plugins to override decorators (#1199)"],
  "8699891b": ["Returned error treated when requesting uncommon URL (#3544)", "Improved FormData support; (#4448)"],
  ee40ea5f: ["make default depend on just published py/pluggy releases", "bump version to 2.7, depend on py-1.4.29"],
  "89731d86": ["This is 0.11-dev", "Use same version specifications as in Werkzeug"],
};
export const prefix = (s: Sample) => s.id.split("/")[0];
const history: Sample[] = read(earlier + "cases");
const previous = new Set(
  ["", "-ast", "-validation", "-extended", "-behavior"].flatMap((suffix) =>
    (read("bench/reports/conflict-review" + suffix + "/cases") as Sample[]).map((s) => s.source),
  ),
);
const fresh: Sample[] = read(dir + "cases");
assert.equal(new Set(fresh.map((s) => s.source)).size, 5);
assert.ok(fresh.every((s) => !previous.has(s.source)));
export const samples = [...history.filter((s) => tasks[prefix(s)]), ...fresh];
assert.equal(samples.length, 22);
assert.equal(new Set(samples.map((s) => s.id)).size, 22);
for (const s of samples) {
  const first = samples.find((other) => prefix(s) === prefix(other))!;
  for (const k of ["base", "ours", "theirs", "path"] as const) assert.equal(first.file[k], s.file[k]);
  assert.ok(tasks[prefix(s)]);
}
export const cases = samples.filter((s) => s.expected === "pass" && s.id.endsWith("/original"));
export const baseline = [...read(earlier + "paired-final").rows, ...read(dir + "comparison").decisions];
export const isNew = (s: Sample) => !previous.has(s.source);
const live = process.argv.includes("--live");
const provider = live ? createProvider(loadSettings(process.cwd())).provider : undefined;
const api = read(dir + "results");
assert.notEqual(api.provider, "mock");
if (provider) {
  assert.equal(provider.id, api.provider);
  assert.equal(provider.model, api.model);
}
export function record(key: string): ModelProvider {
  let i = 0;
  return {
    id: api.provider,
    model: api.model,
    async *stream(req) {
      const index = ++i;
      const request = {
        model: api.model,
        system: req.system,
        inputs: req.messages.map((m) => getText(m.content)),
        limit: req.maxTokens,
        ...(req.disableThinking ? { disableThinking: true } : {}),
      };
      const root = dir + key + "-" + index;
      const payload = JSON.stringify(request);
      const prior = readdirSync(dir)
        .filter((name) => name.startsWith(key + "-" + index) && name.endsWith(".json"))
        .find((name) => JSON.stringify(JSON.parse(readFileSync(dir + name, "utf8")).request) === payload);
      const file = prior
        ? dir + prior
        : root + "-" + createHash("sha256").update(payload).digest("hex").slice(0, 12) + ".json";
      assert.equal(req.tools.length, 0);
      if (existsSync(file)) {
        const saved = JSON.parse(readFileSync(file, "utf8"));
        assert.deepEqual(saved.request, request);
        const replay = new MockProvider([{ text: saved.response, stopReason: saved.stop }]);
        yield* replay.stream(req);
        return;
      }
      assert.ok(provider, "缺少真实模型答复：" + file);
      for await (const ev of provider.stream(req)) {
        if (ev.type === "done") {
          assert.ok(!ev.message.content.some((b) => b.type === "tool_use"));
          const usage: Usage | undefined = ev.message.usage;
          writeFileSync(
            file,
            JSON.stringify(
              { request, response: getText(ev.message.content), stop: ev.message.stopReason, usage },
              null,
              2,
            ),
            { flag: "wx" },
          );
        }
        yield ev;
      }
    },
  };
}

export async function workers<T>(items: T[], run: (item: T) => Promise<void>) {
  let next = 0;
  async function work() {
    while (next < items.length) await run(items[next++]);
  }
  await Promise.all([work(), work()]);
}
