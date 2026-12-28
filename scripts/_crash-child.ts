/** 子进程：跑一轮正常任务，然后进入一个"很慢"的第二轮，等着被父进程杀掉。 */
import { Session } from "../src/core/session.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { Logger } from "../src/util/log.ts";
import { SessionStore } from "../src/session/store.ts";
import { MockProvider } from "../src/providers/mock.ts";
import { writeFileSync } from "node:fs";
import path from "node:path";

const ws = process.argv[2];
const session = new Session({
  workspaceRoot: ws,
  settings: { permissionMode: "bypassPermissions", sandboxMode: "workspace-write", maxTurns: 8, maxTokens: 256 },
  rules: emptyRuleSet(),
  provider: new MockProvider([
    { text: "先建文件", toolCalls: [{ name: "Write", input: { file_path: "a.txt", content: "hello" } }] },
    { text: "文件建好了" },
  ] as never),
  model: "mock-1",
  logger: new Logger("error"),
  approve: async () => "allow",
  store: new SessionStore(path.join(ws, ".harness", "sessions")),
});
await session.init();
console.log("CHILD_SESSION=" + session.sessionId);
writeFileSync(path.join(ws, ".harness", "child-id.txt"), session.sessionId, "utf8");

// 第一轮：写文件 + 正常收尾
for await (const _ev of session.send("第一轮：建个文件", new AbortController().signal)) {
  /* drain */
}
console.log("CHILD_TURN1_DONE messages=" + session.messages.length);

// 在第一次失败落盘、接手者尚未完成时终止进程。
session.setProvider(new MockProvider([
  { toolCalls: [{ name: "Agent", input: { task_id: "api", prompt: "write the three files", scope: ["out"],
    acceptance_criteria: ["written:out/config", "written:out/changed", "written:out/missing"] } }] },
  { toolCalls: ["config", "changed"].map(name => ({ name: "Write",
    input: { file_path: "out/" + name, content: "child-only-body" } })) },
  { text: "partial" },
  { text: "late", delayMs: 60_000 },
]), "mock-1");
for await (const _ev of session.send("第二轮：这一轮会被杀", new AbortController().signal, undefined, ev => {
  if (ev.type === "subagent_start" && ev.label.endsWith("(2/2)")) console.log("RECOVERY_STARTED");
})) {
  /* drain */
}
