import { writeFileSync } from "node:fs";
import { generateBehavior } from "../src/core/generateBehavior.ts";
import { cases, dir, prefix, record, tasks, workers } from "./auto-review-inputs.ts";

await workers(cases, async (s) => {
  const id = prefix(s);
  let specs, problem;
  try {
    specs = await generateBehavior(record(id + "-calibrate"), [s.file], tasks[id]);
  } catch (e) {
    problem = String(e);
    if (!problem.includes("自动行为用例未通过") && !problem.includes("自动用例生成未完整结束")) throw e;
  }
  writeFileSync(dir + id + "-calibrated.json", JSON.stringify({ specs, problem }, null, 2));
  console.log(id, problem ?? specs?.[0].checks.map((c) => c.name));
});
