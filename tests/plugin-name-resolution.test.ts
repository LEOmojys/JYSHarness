import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { satisfies } from "../src/plugins/compat.ts";

test("partial caret ranges respect the first nonzero component", () => {
  for (const [range, allowed, rejected] of [
    ["^1.2", "1.3.0", "2.0.0"], ["^0.2", "0.2.9", "0.3.0"], ["^0.0", "0.0.9", "0.1.0"],
  ]) {
    assert.ok(satisfies(allowed, range).ok);
    assert.equal(satisfies(rejected, range).ok, false);
  }
  assert.equal(satisfies("1.1.9", "^1.2").ok, false);
});

test("CLI attributes name conflicts and activation errors to each installation", () => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), "jys-plugin-names-"));
  const home = path.join(workspace, "home");
  const project = path.join(workspace, ".harness");
  function fixture(root: string, folder: string, manifest: Record<string, unknown>, entry = "export function activate() {}") {
    const dir = path.join(root, "plugins", folder);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ entry: "index.mjs", ...manifest }));
    writeFileSync(path.join(dir, "index.mjs"), entry);
    return dir;
  }
  const left = fixture(project, "left", { name: "shared", version: "1.3.0" });
  const right = fixture(home, "right", { name: "shared", version: "1.3.0" });
  const consumer = fixture(project, "consumer", { name: "consumer", dependencies: { shared: "^1.2" } });
  const broken = fixture(project, "bad-folder", { name: "alias" }, "export function activate(){throw Error('activation failed')}" );
  const good = fixture(home, "good", { name: "healthy" });
  function list(): { dir: string; errors: string[] }[] {
    return JSON.parse(execFileSync(process.execPath, ["src/cli/main.ts", "plugin", "list", "--workspace", workspace, "--json"], {
      env: { ...process.env, HARNESS_HOME: home }, encoding: "utf8",
    })).plugins;
  }
  const first = new Map(list().map(p => [p.dir, p.errors]));
  for (const dir of [left, right]) assert.match(first.get(dir)!.join(), /duplicate plugin name/);
  assert.ok(first.get(consumer)!.length);
  assert.deepEqual(first.get(broken), ["activation failed"]);
  assert.deepEqual(first.get(good), []);
  fixture(home, "right", { name: "shared", enabled: false });
  const second = new Map(list().map(p => [p.dir, p.errors]));
  for (const dir of [left, right, consumer]) assert.deepEqual(second.get(dir), []);
});
