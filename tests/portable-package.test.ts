import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { testWorkspace } from "../scripts/testWorkspace.ts";

test("portable packaging includes runtime assets and excludes private notes, sessions and local settings",
  { skip: process.platform !== "win32" }, () => {
    const root = testWorkspace("distribution");
    const out = join(root, "dist");
    const app = join(out, "JYSHarness");
    const local = ["docs/private.md", "examples/demo-workspace/.harness/sessions/demo.jsonl",
      "examples/demo-workspace/.jysharness/settings.json", "src/.harness/session.js", "src/local.env"];
    const runtime = ["src/cli/main.ts", "src/server/ui/app.js", "src/server/ui/index.html",
      "scripts/sandbox/jys-sandbox.cs", "scripts/templates/plugin/index.ts.tpl", "examples/mock-scenario.json"];
    for (const file of [...local, ...runtime]) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), "fixture");
    }
    for (const name of ["package.json", "scripts/package.ps1", "scripts/templates/jysharness.cmd",
      "scripts/templates/jysharness.vbs", "scripts/templates/install-shortcut.ps1"]) {
      copyFileSync(new URL("../" + name, import.meta.url), join(root, name));
    }
    execFileSync("powershell.exe", ["-NoProfile", "-File", join(root, "scripts/package.ps1"),
      "-OutDir", out, "-NoRuntime", "-NoZip"], { cwd: root, timeout: 30000, windowsHide: true });
    for (const file of runtime) assert.ok(existsSync(join(app, file)), file);
    for (const file of local) assert.ok(!existsSync(join(app, file)), file);
  });
