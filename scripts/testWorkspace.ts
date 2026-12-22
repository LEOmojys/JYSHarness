import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Only remove the workspace this process created, including on failed checks. */
export function testWorkspace(name: string): string {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error("Invalid test workspace name");
  const root = mkdtempSync(join(tmpdir(), "jys-" + name + "-"));
  process.once("exit", () => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  return root;
}
