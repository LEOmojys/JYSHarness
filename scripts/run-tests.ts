import { spawnSync } from "node:child_process";
import { testWorkspace } from "./testWorkspace.ts";

// Keep each run's fixtures together until all test workers have finished.
const tmp = testWorkspace("tests");
const result = spawnSync(process.execPath, ["--test", ...process.argv.slice(2), "tests/*.test.ts"], {
  stdio: "inherit",
  env: { ...process.env, TEMP: tmp, TMP: tmp, TMPDIR: tmp },
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
