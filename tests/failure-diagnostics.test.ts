import { test } from "node:test";
import assert from "node:assert/strict";
import { FailureDiagnostics, hasDiagnostic, needsCommandDiagnostics } from "../src/util/failureDiagnostics.ts";

test("no diagnostic scan for success, missing status, or normal search and comparison status 1", () => {
  for (const command of ["grep term file", "rg.exe pattern", "git --no-pager diff --exit-code", "git -C repo grep x",
    "diff a b", "cmp a b", "findstr pattern file", "test -e filename", "/usr/bin/grep foo"]) {
    assert.equal(needsCommandDiagnostics(command, 1), false, command);
    assert.equal(needsCommandDiagnostics(command, 2), true, command);
  }
  assert.equal(needsCommandDiagnostics("node build.cjs", 0), false);
  assert.equal(needsCommandDiagnostics("node build.cjs", undefined), false);
  assert.equal(needsCommandDiagnostics("git diff && npm test", 1), true);
  assert.equal(needsCommandDiagnostics("pytest", 1), true);
});

test("the preview needs a concrete reason, not just a generic build failure or counters", () => {
  for (const hint of ["Build failed.", "exit_code=1", "Error: command failed with exit status 1",
    "error: 1 error generated.", "Traceback (most recent call last):", "错误率 0%", "编译失败", "错误：请查看日志"]) {
    assert.equal(hasDiagnostic(hint), false, hint);
  }
  for (const hint of ["src/index.ts(1,4): error TS2304: Cannot find name 'run'.",
    "[stderr] Error: ENOENT: no such file or directory", "TypeError: not a function", "找不到模块 foo",
    "构建失败：找不到依赖", "Caused by: java.lang.IllegalStateException", "error[E0432]: unresolved import",
    "FAILED tests/test_read.py::test_case - assert 9 == 5", "npm ERR! code ERESOLVE"]) {
    assert.equal(hasDiagnostic(hint), true, hint);
  }
});

test("streaming diagnostics retain locations, strip controls, redact, deduplicate and stop at three", () => {
  const scan = new FailureDiagnostics();
  scan.visit('Traceback (most recent call last):\n  File "main.py", line 18\n    run()\n');
  scan.visit("\x1b[31mTypeErr");
  scan.visit("or: invalid result\x1b[0m\n[stderr] TypeError: invalid result\n");
  assert.equal(scan.visit("Error: invalid config api_key=private-text\n构建失败：找不到依赖\nError: unnecessary\n"), false);
  const text = scan.render(1000);
  assert.match(text, /2\tFile "main.py", line 18\n4\tTypeError: invalid result/);
  assert.equal(text.match(/TypeError/g)?.length, 1);
  assert.match(text, /6\tError: invalid config api_key=\[REDACTED\]/);
  assert.match(text, /7\t构建失败：找不到依赖/);
  assert.doesNotMatch(text, /unnecessary|private-text|\x1b/);
  assert.ok(scan.render(150).length <= 150);
  assert.equal(scan.render(20), "");
});

test("diagnostic on a long line split across input blocks retains the explanation exactly once", () => {
  const scan = new FailureDiagnostics();
  scan.visit("x".repeat(65510) + " src.ts(3,9): error TS2304:");
  scan.visit(" Cannot find name 'missingAPI'.\n" + "Error: bad data " + "x".repeat(1500) + "\n");
  const text = scan.render(1000);
  assert.match(text, /error TS2304: Cannot find name 'missingAPI'/);
  assert.equal(text.match(/TS2304/g)?.length, 1);
  assert.ok(text.length <= 1000);
  const empty = new FailureDiagnostics();
  empty.visit("Build failed.\nexit_code=1\n");
  assert.equal(empty.render(1000), "");
});
