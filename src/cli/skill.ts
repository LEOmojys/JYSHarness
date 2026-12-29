/**
 * `jys skill …`：列出/导入技能。
 *
 * 重点是 DSH 兼容：DSH 的技能是**扁平 `*.md` + frontmatter**（name/description/whenToUse/role/enabled），
 * 而 JYSHarness 的技能发现本来就认扁平 .md，所以两者在格式上天然兼容 ——
 * 缺的只是一个"把它们放到位"的命令，而不是转换器。
 */
import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { configHome } from "../core/configStore.ts";
import { discoverSkillsWithWarnings, previewProjectSkill, reviewProjectSkills } from "../core/skills.ts";
import { createInterface } from "node:readline/promises";

const NL = String.fromCharCode(10);
const terminalText = (value: string) => value.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");

function usage(): string {
  return [
    "jys skill list [--json]                     列出当前工作区能看到的技能",
    "jys skill trust <name> [name...]            查看内容并确认当前版本",
    "jys skill revoke <name> [name...]           撤销项目技能信任",
    "jys skill import-dsh <dir> [--to project|user]  导入 DSH 格式的技能目录（扁平 *.md）",
  ].join(NL);
}

export async function runSkill(argv: string[], workspace: string): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: {
      json: { type: "boolean" }, to: { type: "string" }, help: { type: "boolean", short: "h" },
    } });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 2;
  }
  const { values, positionals } = parsed;
  const [action = "list", src] = positionals;
  if (values.help) { console.log(usage()); return 0; }

  if (action === "list") {
    if (src !== undefined || values.to !== undefined) { console.error(usage()); return 2; }
    const res = discoverSkillsWithWarnings(workspace);
    if (values.json) {
      console.log(JSON.stringify({ skills: res.skills.map((s) => ({ name: s.name, description: s.description, source: s.source, dir: s.dir, invocation: s.invocation })), project: res.project, warnings: res.warnings }, null, 2));
      return 0;
    }
    console.log("工作区：" + workspace);
    for (const s of res.project) {
      console.log("  " + s.name.padEnd(24) + "[" + (s.shadowed ? "同名未启用" : s.status) + "] " + (s.invocation ?? "") + " " + JSON.stringify(s.file));
    }
    for (const s of res.skills.filter(s => s.source !== "project")) {
      console.log("  " + s.name.padEnd(24) + "[" + s.source + "] " + (s.invocation ?? "") + " " + s.description.slice(0, 60));
    }
    console.log(NL + "共 " + res.skills.length + " 个技能" + (res.warnings.length ? "，" + res.warnings.length + " 条提示" : ""));
    for (const w of res.warnings) console.log("  ! " + terminalText(w));
    return 0;
  }

  if (action === "trust" || action === "revoke") {
    if (!src || values.json || values.to) { console.error(usage()); return 2; }
    const { project } = discoverSkillsWithWarnings(workspace);
    try {
      const revisions = positionals.slice(1).map(name => {
        const matches = project.filter(s => s.name === name || s.file === name);
        if (matches.length !== 1) throw new Error("找不到唯一的项目技能，请使用 skill list 核对相对路径。");
        return matches[0].revision;
      });
      if (action === "trust") {
        if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("请在交互终端或网页技能面板中审核。");
        for (const id of revisions) {
          const item = project.find(s => s.revision === id)!;
          const preview = previewProjectSkill(workspace, project, id);
          console.log(terminalText(JSON.stringify(item.file) + "\n" + preview));
        }
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          if (await rl.question("以上预览已脱敏，信任选中的 " + revisions.length + " 个项目技能？输入 yes 确认 > ") !== "yes") return 1;
        } finally { rl.close(); }
      }
      reviewProjectSkills(workspace, revisions, action);
      console.log(action === "trust" ? "已信任所选技能版本。" : "已撤销所选技能的信任。");
      return 0;
    } catch (err) {
      console.error(err instanceof Error ? err.message : "审核失败。");
      return 1;
    }
  }

  if (action === "import-dsh") {
    const to = values.to ?? "project";
    if (!src || positionals.length !== 2 || values.json || (to !== "user" && to !== "project")) {
      console.error(usage());
      return 2;
    }
    const target = to === "user" ? path.join(configHome(), "skills") : path.join(workspace, ".harness", "skills");
    if (!existsSync(src) || !statSync(src).isDirectory()) {
      console.error("不是目录：" + src);
      return 2;
    }
    mkdirSync(target, { recursive: true });

    let copied = 0;
    let skipped = 0;
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
      try {
        copyFileSync(path.join(src, entry.name), path.join(target, entry.name), constants.COPYFILE_EXCL);
        copied++;
      } catch (err) {
        if (!(err instanceof Error && "code" in err && err.code === "EEXIST")) throw err;
        skipped++;
      }
    }

    const after = discoverSkillsWithWarnings(workspace);
    console.log("从 " + src + " 导入到 " + target);
    console.log("  复制 " + copied + " 个，跳过 " + skipped + " 个已存在");
    console.log("  当前可见技能：" + after.skills.length + " 个" + (to === "user" ? "（用户级，对所有项目生效）" : "（项目技能需在技能面板或通过 skill trust 审核）"));
    return 0;
  }

  console.log(usage());
  return 2;
}
