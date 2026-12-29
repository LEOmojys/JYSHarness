/* JYSHarness desktop UI — no framework, no build step. */
const $ = (id) => document.getElementById(id);

let state = null;
let liveText = null;
let liveSessionId = ""; // liveText 属于哪个会话，切换时不能接到别的会话上
let liveUsageSeen = { input: 0, output: 0, read: 0, create: 0 }; // usage 是本回合累计，用差值累加
let activePanel = "files";
let filesPath = "";
let fileEntries = [];
let fileError = "";
let pendingImages = []; // { mediaType, data, name }
let skillDraft = null;

const BEHAVIOR_LABEL = { deny: "拒绝", ask: "询问", allow: "允许" };

const SANDBOX_LABEL = {
  "read-only": "只读",
  "workspace-write": "工作区可写",
  "danger-full-access": "沙箱关闭",
};

const REASON_LABEL = {
  completed: "正常完成",
  max_turns: "达到轮次上限",
  blocking_limit: "触及硬限制",
  aborted: "已取消",
  prompt_too_long: "上下文超长",
  model_error: "模型错误",
  stop_hook_prevented: "被 Stop Hook 阻止",
  review_required: "依赖变更尚未通过复核",
  skill_unavailable: "指定技能未加载",
  stalled: "子任务反复修改后测试仍未改善",
  max_output_tokens: "输出被截断（多次续写仍不够）",
};

function reasonLabel(reason) {
  return REASON_LABEL[reason] || reason;
}

/** 权限决策的原因码 -> 中文说明（服务端返回的 message 是给开发者看的）。 */
const PERMISSION_REASON_TEXT = {
  credential_deny: "禁止文件工具访问私钥或凭据存储。",
  sensitive_read: "可能包含敏感配置，仅可单次批准。已识别的凭据会脱敏，其他内容可能发送给模型。",
  external_read: "读取工作区外的文件需要单次确认，内容可能发送给模型。",
  hardcoded_deny: "该操作被硬编码策略禁止，无法通过配置放行。",
  rule_deny: "被规则拒绝。",
  rule_ask: "规则要求确认。",
  tool_check_deny: "工具自身的安全检查拒绝了该操作。",
  tool_check_ask: "该操作超出常规范围，需要确认。",
  rule_allow: "符合放行规则。",
  mode_bypass: "高自主模式允许常规操作。",
  auto_safe_command: "命令分类为低风险。",
  auto_needs_review: "当前操作需要确认。",
  approved_task: "已批准本次任务内相同的请求",
  approved_session: "已批准本会话内相同的请求",
  approved_once: "单次批准",
  task_grant: "复用任务授权",
  session_grant: "复用会话授权",
  approval_denied: "审批拒绝或超时",
  approval_expired: "审批失效",
  approval_cancelled: "任务取消，审批已终止",
  permission_changed: "权限或目标已变化",
  hook_deny: "钩子拒绝",
  mode_accept_edits: "当前模式会自动接受文件编辑。",
  mode_plan_deny: "计划模式为只读。",
  mode_dont_ask: "当前为不询问模式，需要确认的操作一律拒绝。",
  read_only_default: "只读工具默认放行。",
  default_ask: "此操作需要你的确认。",
};

function permissionReasonText(decision) {
  return PERMISSION_REASON_TEXT[decision.reason] || decision.message || "";
}

/** 服务端下发的结构化提示（带 code），前端负责翻译。 */
function noticeText(ev) {
  const p = ev.params || {};
  switch (ev.code) {
    case "turn_failed":
      return "本轮执行失败：" + (p.message || "");
    case "undo_done":
      return "撤销 " + p.id + "，已恢复 " + p.count + " 个文件" +
        (p.skipped ? "，跳过 " + p.skipped + " 个文件。请检查后续修改、权限或文件占用。" : "");
    case "undo_none":
      return "没有可撤销的改动";
    case "mcp_failed":
      return "MCP 服务器 " + p.server + " 连接失败：" + (p.message || "");
    default:
      return ev.text || "";
  }
}

/* ---------------- dom helpers ---------------- */
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}
function button(cls, label, onClick) {
  const b = el("button", cls, label);
  b.addEventListener("click", onClick);
  return b;
}

/* ---------------- sessions ---------------- */
function renderSessions() {
  const list = $("sessionList");
  list.innerHTML = "";
  for (const s of state.sessions || []) {
    const item = el("div", "session-item" + (s.id === state.sessionId ? " current" : ""));
    const title = el("span", "s-title", s.title || "（空会话）");
    title.title = s.title || "";
    item.appendChild(title);
    if (s.queued) item.appendChild(el("span", "pill", "排队中"));
    else if (s.running) item.appendChild(el("span", "s-dot"));
    const del = button("icon-btn s-del", "×", (e) => {
      e.stopPropagation();
      confirmDeleteSession(s);
    });
    del.title = "删除这个对话";
    item.appendChild(del);
    item.title = s.id;
    item.addEventListener("click", () => switchSession(s.id));
    list.appendChild(item);
  }
  if (!state.sessions || !state.sessions.length) list.appendChild(el("div", "panel-empty", "暂无会话"));
}

/** 删除是破坏性的，必须二次确认；确认框里带上标题，避免删错。 */
function confirmDeleteSession(session) {
  const isCurrent = session.id === state.sessionId;
  confirmDialog({
    title: "删除对话",
    text:
      "确定删除「" + (session.title || "（空会话）") + "」？" +
      (isCurrent ? "当前正在使用这个会话，" : "") +
      "对话记录会从磁盘移除，无法恢复。",
    okLabel: "删除",
    onOk: async () => {
      const res = await fetch("/api/sessions", {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ action: "delete", id: session.id }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        notice("删除失败：" + (data.error || res.status));
        return;
      }
      renderState(data);
    },
  });
}

async function switchSession(id) {
  if (!state) return;
  if (id === state.sessionId) return;
  // 待发送的图片属于当前会话的草稿，切走就丢弃，避免串到别的会话里发出去。
  pendingImages = [];
  const res = await fetch("/api/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "activate", id }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    notice("无法切换会话：" + (err.error || res.status));
    return;
  }
  renderState(await res.json());
}

async function newSession(fork) {
  pendingImages = [];
  const res = await fetch("/api/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: fork ? "fork" : "new" }),
  });
  if (!res.ok) {
    // 以前失败是静默的：点"新建"没反应，用户只能反复点。
    const err = await res.json().catch(() => ({}));
    notice("新建会话失败：" + (err.error || res.status));
    return;
  }
  renderState(await res.json());
}

/* ---------------- sidebar panels ---------------- */
async function loadFiles(p) {
  try {
    const r = await fetch("/api/files?path=" + encodeURIComponent(p || ""));
    if (!r.ok) throw new Error("HTTP " + r.status);
    const data = await r.json();
    filesPath = data.path || "";
    fileEntries = data.entries || [];
    fileError = "";
  } catch (e) {
    fileError = String(e.message || e);
    fileEntries = [];
  }
  renderPanel();
}

function renderPanel() {
  const body = $("panelBody");
  body.innerHTML = "";
  document.querySelectorAll("#panelTabs button").forEach((b) => {
    b.classList.toggle("active", b.dataset.panel === activePanel);
  });

  if (activePanel === "files") {
    const crumbs = el("div", "file-crumbs");
    crumbs.appendChild(el("span", "", "工作区/"));
    if (filesPath) {
      crumbs.appendChild(button("", "..", () => loadFiles(filesPath.split("/").slice(0, -1).join("/"))));
      crumbs.appendChild(el("span", "", filesPath));
    }
    body.appendChild(crumbs);
    if (fileError) body.appendChild(el("div", "panel-empty", fileError));
    for (const f of fileEntries) {
      const row = el("div", "file-entry");
      row.appendChild(el("span", "fi", f.type === "dir" ? "▸" : "·"));
      row.appendChild(el("span", "", f.name));
      row.addEventListener("click", () => (f.type === "dir" ? loadFiles(f.path) : openFile(f.path)));
      body.appendChild(row);
    }
    if (!fileEntries.length && !fileError) body.appendChild(el("div", "panel-empty", "空目录"));
    return;
  }

  if (activePanel === "todos") {
    const todos = state.todos || [];
    if (!todos.length) body.appendChild(el("div", "panel-empty", "暂无待办。模型在多步任务中会调用 TodoWrite 记录进度。"));
    for (const t of todos) {
      const cls = t.status === "completed" ? "done" : t.status === "in_progress" ? "active" : "";
      const row = el("div", "todo-item " + cls);
      row.appendChild(el("span", "box"));
      row.appendChild(el("span", "", t.content));
      body.appendChild(row);
    }
    return;
  }

  if (activePanel === "jobs") {
    renderJobsPanel(body, state.sessionId, state.jobs || []);
    return;
  }

  if (activePanel === "skills") {
    body.appendChild(button("ghost", "管理技能", () => openSettings("skills")));
    return renderSkills(body, state);
  }

  body.appendChild(rulesEditor());
}

function addSkillControls(item, skill, session, skills) {
  const { name, invocation } = skill;
  if (invocation) item.appendChild(el("div", "skill-desc", invocation === "auto" ? "仅模型自动选择" : "仅手动指定"));
  if (invocation === "auto") return;
  const btn = button("ghost", "使用", () => {
    if (state?.sessionId !== session) return notice("会话已切换，请重新选择技能。");
    const input = $("input");
    const simple = /^[\p{L}_][\p{L}\p{N}_.-]*$/u.test(name) && !/^[A-Z_][A-Z_0-9]*$/.test(name);
    let task = input.value.trimStart();
    const prefixes = new Map();
    // Keep valid selections, replacing stale names in a rejected draft.
    while (true) {
      const match = /^\$(?:\[([^\r\n]{1,128}?)\]|(?![A-Z_][A-Z_0-9]*(?:\s|$))([\p{L}_][\p{L}\p{N}_.-]*)(?!\s*=))(?:\s+|$)/u.exec(task);
      if (!match) break;
      const previous = match[1] ?? match[2];
      if (skills.some(s => s.name === previous && s.invocation !== "auto")) prefixes.set(previous, match[0].trim());
      task = task.slice(match[0].length);
    }
    const prefix = simple && !task.startsWith("=") ? "$" + name : "$[" + name + "]";
    prefixes.set(name, prefix);
    if (prefixes.size > 3) {
      const message = "最多组合 3 个技能，请先在输入框移除一个。";
      return $("settingsModal").classList.contains("hidden") ? notice(message) : settingsMessage(message, true);
    }
    input.value = [...prefixes.values()].join(" ") + " " + task;
    closeSettings();
    input.dispatchEvent(new Event("input"));
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  });
  btn.title = "添加到本次任务，发送时一起加载";
  item.appendChild(btn);
}

function renderSkills(body, snapshot, manage = false) {
    const skills = snapshot.skills || [];
    const project = snapshot.projectSkills || [];
    const session = snapshot.sessionId;
    const selected = new Set();
    const revokeButton = s => button("ghost", s.status === "changed" ? "撤销旧版信任" : "撤销信任", async () => {
      if (confirm("撤销该项目技能的信任？该工作区进行中的任务将停止，历史消息仍保留。")) await update("revoke", [s.revision]);
    });
    const update = async (action, revisions, content) => {
      try {
        const res = await fetch("/api/skills", { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ session, action, revisions, content }) });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "操作失败");
        if (manage && !["preview", "editor"].includes(action)) {
          await refreshSkillManager();
          settingsMessage(data.backup ? "已移除，备份位于 " + data.backup :
            action === "create" || action === "edit" ? "已保存，请核对当前版本的审核状态。" : "技能信任已更新。");
        }
        return data;
      } catch (e) {
        if (manage) settingsMessage("技能操作失败，" + e.message, true);
        else notice("技能审核失败，" + e.message);
      }
    };
    if (manage) skillEditor(body, update);
    if (skills.length) body.appendChild(el("div", "skill-desc", "点「使用」添加技能，或输入 $技能一 $技能二 任务。最多组合 3 个，删除前缀即可取消。"));
    body.appendChild(button("ghost", "重新扫描", () => manage ? refreshSkillManager(true) : command("skills")));
    if (!skills.length && !project.length) body.appendChild(el("div", "panel-empty", "暂无技能。添加 .harness/skills/<名称>/SKILL.md"));
    const pending = project.filter(s => s.status !== "trusted" && !s.shadowed);
    if (pending.length) {
      const submit = button("ghost", "信任选中项", async () => {
        if (!selected.size || !confirm("信任选中的 " + selected.size + " 个项目技能？技能内容将可供模型使用。")) return;
        await update("trust", [...selected]);
      });
      submit.disabled = true;
      body.append(submit, el("div", "skill-desc", "逐项查看内容并勾选。仅信任已核实的版本，预览已做常见凭据脱敏。"));
      for (const s of pending) {
        const row = el("div", "skill-item");
        const check = el("input");
        check.type = "checkbox";
        check.disabled = true;
        check.onchange = () => {
          if (check.checked) selected.add(s.revision);
          else selected.delete(s.revision);
          submit.disabled = !selected.size;
        };
        const label = el("label", "skill-name", s.name + (s.status === "changed" ? " · 已变更" : " · 待审核"));
        label.prepend(check);
        row.append(label, el("div", "skill-desc", s.file));
        row.appendChild(skillPreview(s, check, update));
        if (manage) skillActions(row, s, update);
        if (s.status === "changed") row.appendChild(revokeButton(s));
        body.appendChild(row);
      }
    }
    for (const s of project.filter(s => s.status === "trusted" || s.shadowed)) {
      const item = el("div", "skill-item");
      item.append(el("div", "skill-name", s.name + (s.shadowed ? " · 同名未启用" : " · 已信任")),
        el("div", "skill-desc", s.file), skillPreview(s, null, update));
      if (!s.shadowed && s.status === "trusted") addSkillControls(item, s, session, skills);
      if (manage) skillActions(item, s, update);
      if (s.status !== "pending") item.appendChild(revokeButton(s));
      body.appendChild(item);
    }
    for (const s of skills.filter(s => s.source !== "project")) {
      const item = el("div", "skill-item");
      item.appendChild(el("div", "skill-name", s.name));
      if (s.description) item.appendChild(el("div", "skill-desc", s.description));
      item.appendChild(el("div", "skill-desc", s.source === "plugin" ? "插件技能" : "用户技能"));
      addSkillControls(item, s, session, skills);
      body.appendChild(item);
    }
}

function skillPreview(skill, check, update) {
  const details = el("details", "skill-desc");
  details.appendChild(el("summary", "", "查看内容"));
  details.ontoggle = async () => {
    if (!details.open || details.querySelector("pre")) return;
    const data = await update("preview", [skill.revision]);
    if (!data) return;
    details.appendChild(el("pre", "", data.content));
    if (check) check.disabled = false;
  };
  return details;
}

async function saveRules(next) {
  const session = state.sessionId;
  const res = await fetch("/api/rules", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...next, session }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    notice("规则被拒绝：" + (err.error || res.status));
    return;
  }
  const saved = await res.json();
  if (state.sessionId !== session) return;
  state.ruleArrays = saved;
  renderPanel();
}

function rulesEditor() {
  const box = el("div", "rules-editor");
  const draft = state.ruleArrays || { allow: [], deny: [], ask: [] };
  const journal = el("details");
  journal.appendChild(el("summary", "", "最近权限决策 · " + (state.permissionHistory || []).length));
  for (const item of (state.permissionHistory || []).slice().reverse()) {
    const row = el("div", "permission-record");
    row.appendChild(el("strong", "", new Date(item.at).toLocaleTimeString() + " · " + item.tool + " · " + BEHAVIOR_LABEL[item.behavior]));
    row.appendChild(el("span", "muted", (item.origin === "subagent" ? "子任务 · " : "") + (PERMISSION_REASON_TEXT[item.reason] || item.reason)));
    journal.appendChild(row);
  }
  box.appendChild(journal);
  const inherited = (state.rules || []).filter(rule => rule.source !== "project");
  if (inherited.length) {
    const other = el("details");
    other.appendChild(el("summary", "", "其他来源的生效规则 · " + inherited.length));
    for (const rule of inherited) {
      other.appendChild(el("div", "permission-record", rule.source + " · " + BEHAVIOR_LABEL[rule.behavior] + " · " + rule.text));
    }
    box.appendChild(other);
  }
  box.appendChild(button("ghost", "撤销临时授权（会话 " + (state.sessionGrants || 0) + " 条）", () => setSetting({ revoke: true })));
  const hint = el("div", "panel-empty", "规则保存到当前项目。拒绝优先，强制询问须逐次批准。修改规则会清除临时授权。");
  box.appendChild(hint);

  for (const behavior of ["deny", "ask", "allow"]) {
    const group = el("div", "rule-group");
    group.appendChild(el("div", "rule-group-title", BEHAVIOR_LABEL[behavior] || behavior));
    const list = draft[behavior] || [];
    for (const rule of list) {
      const row = el("div", "rule-row");
      const code = el("code", "", rule);
      row.appendChild(code);
      row.appendChild(
        button("icon-btn", "×", () => {
          const next = { ...draft, [behavior]: list.filter((r) => r !== rule) };
          void saveRules(next);
        }),
      );
      group.appendChild(row);
    }
    if (!list.length) group.appendChild(el("div", "panel-empty", "无"));
    const addRow = el("div", "rule-add");
    const input = el("input", "rule-input");
    input.placeholder =
      behavior === "allow" ? "Bash(git status)" : behavior === "ask" ? "Bash(npm install *)" : "Read(.env*)";
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        add();
      }
    });
    const add = () => {
      const value = input.value.trim();
      if (!value) return;
      const next = { ...draft, [behavior]: [...list, value] };
      void saveRules(next);
    };
    addRow.appendChild(input);
    addRow.appendChild(button("ghost", "添加", add));
    group.appendChild(addRow);
    box.appendChild(group);
  }
  return box;
}

/* ---------------- transcript ---------------- */
function summariseInput(name, input) {
  if (!input) return "";
  if (name === "Bash") return String(input.command || "").slice(0, 140);
  if (input.file_path) return String(input.file_path);
  if (input.pattern) return String(input.pattern);
  if (input.url) return String(input.url);
  if (input.name) return String(input.name);
  return JSON.stringify(input).slice(0, 140);
}

function relPath(p) {
  if (!state || !state.workspace) return p;
  const base = state.workspace.replace(/\\/g, "/").replace(/\/$/, "");
  const norm = String(p).replace(/\\/g, "/");
  return norm.startsWith(base + "/") ? norm.slice(base.length + 1) : p;
}

function diffBlock(changes) {
  const box = el("div", "diff");
  for (const c of changes) {
    const head = el("div", "diff-file");
    const adds = (c.diff || []).filter((l) => l.kind === "add").length;
    const dels = (c.diff || []).filter((l) => l.kind === "del").length;
    head.textContent =
      (c.created ? "新建 " : "修改 ") + relPath(c.path) + "　＋" + adds + (dels ? "　－" + dels : "");
    head.style.cursor = "pointer";
    head.addEventListener("click", (e) => {
      e.stopPropagation();
      openFile(c.path);
    });
    box.appendChild(head);
    for (const line of c.diff || []) {
      const row = el("div", "diff-line " + line.kind);
      row.appendChild(el("span", "ln", line.kind === "add" ? "+" : line.kind === "del" ? "-" : ""));
      row.appendChild(el("span", "", line.text));
      box.appendChild(row);
    }
  }
  return box;
}

function changesFor(toolUseId) {
  const all = (state && state.changes) || [];
  const mine = all.filter((c) => c.toolUseId === toolUseId);
  return mine.length ? mine : null;
}

function toolCard(name, input, result, durationMs, id, extraChanges) {
  const wrap = el("div", "tool" + (result && result.isError ? " err" : ""));
  if (id) wrap.dataset.toolId = String(id);
  const head = el("div", "tool-head");
  head.appendChild(el("span", "tool-icon", result && result.isError ? "x" : "+"));
  head.appendChild(el("span", "tool-name", name));
  head.appendChild(el("span", "tool-summary", summariseInput(name, input)));
  if (durationMs !== undefined) head.appendChild(el("span", "tool-time", durationMs + "ms"));
  head.addEventListener("click", () => wrap.classList.toggle("open"));
  wrap.appendChild(head);
  const body = el("pre", "tool-body");
  body.textContent = result ? result.content : "（执行中…）";
  wrap.appendChild(body);
  const changes = (result && result.metadata && result.metadata.changes) || extraChanges || null;
  if (changes && changes.length) {
    wrap.appendChild(diffBlock(changes));
    // 文件改动就是这个调用的结果：默认展示 diff，原始输出按需展开。
    if (changes.length <= 3) wrap.classList.add("show-diff");
  }
  return wrap;
}

function noticeLine(text, level) {
  const n = el("div", "msg");
  const body = el("div", "msg-body");
  const p = el("div", "muted small", text);
  if (level === "warn") p.style.color = "var(--amber)";
  body.appendChild(p);
  n.appendChild(body);
  return n;
}

// 长会话一次渲染几百条消息、每条都做 markdown 解析，会把主线程卡住（切会话/重连时最明显）。
// 只渲染最近 RENDER_LIMIT 条，并提示被折叠的数量。

function emptyState() {
  const wrap = el("div", "empty");
  wrap.innerHTML =
    '<div class="welcome-mark" aria-hidden="true">&gt;_</div><h2>今天想做点什么？</h2><p>从当前工作区开始，阅读代码、整理项目或实现一个想法。</p>';
  const hints = el("div", "hints");
  for (const [label, prompt] of [
    ["总结这个仓库", "读一下 README，用五条要点总结这个项目的架构。"],
    ["找出无用文件", "扫一遍工作区，列出看起来没有被使用的文件。"],
    ["加一个功能", "给 CLI 加一个 --version 参数，并接入帮助输出。"],
  ]) {
    const chip = button("chip", label, () => {
      $("input").value = prompt;
      $("input").focus();
    });
    hints.appendChild(chip);
  }
  wrap.appendChild(hints);
  const quick = el("div", "quick-projects");
  wrap.appendChild(quick);
  void fillQuickProjects(quick);
  return wrap;
}

/** 空状态里的"继续上次的项目"：常用路径优先，其次是最近打开的。 */
async function fillQuickProjects(box) {
  try {
    const data = await (await fetch("/api/workspaces")).json();
    const seen = new Set();
    const items = [];
    for (const entry of [...(data.favorites || []), ...(data.recent || [])]) {
      if (seen.has(entry.path) || !entry.exists) continue;
      seen.add(entry.path);
      items.push(entry);
    }
    const others = items.filter((e) => e.path !== (state && state.workspace));
    if (!others.length) return;
    box.innerHTML = "";
    box.appendChild(el("div", "quick-title", "快捷入口"));
    const row = el("div", "hints");
    for (const entry of others.slice(0, 5)) {
      const chip = button("chip quick", (entry.favorite ? "★ " : "") + entry.name, () => void chooseWorkspace(entry.path));
      chip.title = entry.path;
      row.appendChild(chip);
    }
    box.appendChild(row);
  } catch {
    /* 快捷入口是增强项，失败就不显示 */
  }
}

function renderTurnStatus(running, queued) {
  $("statusDot").className = "dot" + (running ? " busy" : "");
  $("stopBtn").classList.toggle("hidden", !running);
  $("stopBtn").textContent = queued ? "取消排队" : "停止";
  $("sendBtn").disabled = !!running;
}

function renderState(next) {
  if (state?.sessionId !== next.sessionId) {
    showJobNotice("");
    liveTools.clear();
  }
  state = next;
  const skillsTab = document.querySelector('#panelTabs [data-panel="skills"]');
  const awaiting = (next.projectSkills || []).filter(s => s.status !== "trusted" && !s.shadowed).length;
  if (skillsTab) skillsTab.textContent = awaiting ? "技能 (" + awaiting + ")" : "技能";
  renderForegroundActions(next.sessionId, next.foreground);
  $("brandSub").textContent = next.provider + " · " + next.sessionId.slice(-6);
  $("sessionTitle").textContent = next.title || "新会话";
  $("modelTag").textContent = next.model;
  $("wsName").textContent = baseName(next.workspace);
  $("workspaceChip").title = next.workspace;
  if (lastWorkspace !== next.workspace) {
    lastWorkspace = next.workspace;
    filesPath = "";
    fileEntries = [];
    fileError = "";
  }
  $("sandboxTag").textContent = SANDBOX_LABEL[next.sandbox] || next.sandbox;
  const policy = visiblePolicy(next.mode, next.approvalPolicy, next.autoApproveEdits);
  $("modeSelect").value = policy.mode;
  $("approvalSelect").value = policy.approvalPolicy;
  $("editsSelect").value = policy.autoApproveEdits ? "auto" : "ask";
  $("editsSelect").disabled = policy.mode === "plan" || policy.mode === "bypassPermissions" || next.sandbox === "read-only";
  $("modeHint").textContent = modeDescription(policy.mode, next.sandbox);
  $("agentModeSelect").value = next.agentMode || "default";
  $("sandboxSelect").value = next.sandbox;
  // 模式是"想要什么"，enforcement 是"实际有什么"：沙箱没装上时必须让人看见。
  const enf = next.sandboxEnforcement;
  const warnChip = $("sandboxWarn");
  if (warnChip) {
    const showWarning = enf && !enf.enforced && next.sandbox !== "danger-full-access";
    warnChip.style.display = showWarning ? "" : "none";
    if (enf) {
      warnChip.title = "OS 沙箱未生效：" + enf.note;
      $("sandboxSelect").title = "文件沙箱 — " + enf.note;
    }
  }
  renderTurnStatus(next.running, next.queued);
  renderStatsChip(next);
  $("costLabel").textContent = "$" + (next.cost ? next.cost.totalUsd.toFixed(4) : "0.0000");
  if (next.cost && next.cost.cacheHitRate > 0) {
    $("costLabel").title =
      "提示缓存命中 " + (next.cost.cacheHitRate * 100).toFixed(0) + "%（读 " +
      next.cost.cacheReadTokens + " / 写 " + next.cost.cacheCreationTokens + "）";
    $("costLabel").textContent += " · 缓存 " + (next.cost.cacheHitRate * 100).toFixed(0) + "%";
  }
  renderSessions(); renderPanel();
  // 首次启动且没有模型凭据时，直接把设置面板弹出来。
  if (next.provider === "unconfigured" && !window.__askedForKey) {
    window.__askedForKey = true;
    setTimeout(() => void openSettings(), 400);
  }
  if (activePanel === "files" && !fileEntries.length && !fileError) loadFiles(filesPath);
  const t = $("transcript");
  // 重建 transcript 会把流式节点一起扔掉：先记住已收到的内容，重建后如果这一轮
  // 还在跑就把 live 节点接回去。否则后续 text_delta 会写进已经脱离文档的节点，
  // 界面上的回答看起来"消失"了，直到 turn_end 才整段跳出来。
  // 只有"这一轮的 live 内容确实属于当前会话"时才接回去：
  // 否则切到别的会话会把上一个会话正在输出的文字接过来（串台）。
  if (liveSessionId && liveSessionId !== next.sessionId) resetTurnWindow();
  const sameSession = Boolean(liveSessionId) && liveSessionId === next.sessionId;
  const streaming = liveText && sameSession ? { text: liveText.text, thinking: liveText.thinkingText } : null;
  liveText = null;
  liveSessionId = next.sessionId;
  t.innerHTML = "";
  t.appendChild(next.messages.length ? renderMessages(next.messages) : emptyState());
  if (next.running && streaming) {
    const live = liveAssistant();
    if (streaming.text) {
      live.text = streaming.text;
      live.body.textContent = streaming.text;
    }
    if (streaming.thinking) {
      const block = thinkingBlock(live);
      live.thinkingText = streaming.thinking;
      block.pre.textContent = live.thinkingText;
      block.summary.textContent = "思考过程（" + live.thinkingText.length + " 字）";
    }
  }
  updateMeter();
  scrollToBottom();
}

function fmtTokens(n) {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
  if (n >= 1000) return Math.round(n / 100) / 10 + "k";
  return String(n);
}

function updateMeter() {
  if (!state) return;
  const used = state.contextTokens || 0;
  const win = state.contextWindow || 0;
  const pct = win ? Math.round((used / win) * 1000) / 10 : 0;
  $("meter").textContent =
    state.messages.length + " 条 · 上下文 ~" + fmtTokens(used) + (win ? " / " + fmtTokens(win) + "（" + pct + "%）" : "") +
    " · " + state.stats.turns + " 轮 · " + state.stats.toolCalls + " 次工具 · 检查点 " + (state.checkpoints || 0);
}

function scrollToBottom() {
  const t = $("transcript");
  t.scrollTop = t.scrollHeight;
}
function atBottom() {
  const t = $("transcript");
  return t.scrollHeight - t.scrollTop - t.clientHeight < 90;
}

/* ---------------- live streaming ---------------- */
function liveAssistant() {
  if (liveText) return liveText;
  const node = el("div", "msg assistant");
  const head = el("div", "msg-head");
  head.appendChild(el("div", "avatar assistant", "A"));
  head.appendChild(el("span", "msg-role", "助手"));
  node.appendChild(head);
  const body = el("div", "msg-body md");
  node.appendChild(body);
  const t = $("transcript");
  const empty = t.querySelector(".empty");
  if (empty) empty.remove();
  mountLiveIntoCurrentTurn(node);
  liveText = { node, body, text: "", thinking: null, thinkingText: "" };
  liveSessionId = state ? state.sessionId : "";
  // 注意：live 节点在 stream 期间存在，state 重渲染后由 renderMessages 重新生成
  void 0;
  return liveText;
}

/**
 * 推理流（reasoning_content）的折叠块。
 *
 * 只在**本轮**存在：它不写进 transcript、不发给模型、也不计入上下文，
 * 刷新后消失。默认折叠，标题显示字数 —— 用户想看细节就展开。
 */
function thinkingBlock(live) {
  if (live.thinking) return live.thinking;
  const box = el("details", "thinking");
  const summary = el("summary", "thinking-head", "思考过程（0 字）");
  const pre = el("div", "thinking-body");
  box.appendChild(summary);
  box.appendChild(pre);
  // 插到正文之前
  live.node.insertBefore(box, live.body);
  live.thinking = { box, summary, pre };
  return live.thinking;
}

const liveTools = new Map();

// 流式增量必须节流：模型一次回复可能有上万个 delta，思考过程甚至十几万字符。
// 每个 delta 都把累计文本整段写回 DOM 是 O(n²)，主线程会被拖死（表现为"卡死无响应"）。
// 这里只累积字符串，用一次 rAF 把当前 live 节点的文本刷新一次。
let deltaFlushQueued = false;
function scheduleDeltaFlush() {
  if (deltaFlushQueued) return;
  deltaFlushQueued = true;
  const run = () => {
    deltaFlushQueued = false;
    const live = liveText;
    if (!live) return;
    if (live.dirtyText) {
      live.dirtyText = false;
      live.body.textContent = live.text;
    }
    if (live.dirtyThinking && live.thinking) {
      live.dirtyThinking = false;
      live.thinking.pre.textContent = live.thinkingText;
      live.thinking.summary.textContent = "思考过程（" + live.thinkingText.length + " 字）";
    }
    // 每帧只读一次滚动位置（读 scrollHeight 会强制 reflow）
    if (live.followBottom !== false && atBottom()) scrollToBottom();
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
  else setTimeout(run, 60);
}

function handleEvent(ev) {
  const sid = ev.sessionId || (ev.state && ev.state.sessionId);
  const draft = skillDraft?.session === sid ? skillDraft : null;
  if (draft && ev.type === "turn_end") skillDraft = null;
  if (ev.type === "state" && ev.pendingApprovals) syncPermissions(ev.pendingApprovals);
  if (state && sid && ["turn_queued", "turn_start", "turn_end"].includes(ev.type)) {
    const entry = state.sessions?.find(s => s.id === sid);
    if (entry) {
      entry.running = ev.type !== "turn_end";
      entry.queued = ev.type === "turn_queued";
      renderSessions();
    }
  }
  // 审批事件必须跨会话显示：它对应一个正在阻塞的工具调用。
  // 以前这里对所有事件做 sessionId 过滤，切到别的会话后审批永远不弹，
  // 10 分钟后服务端自动 deny，整轮白跑且没有任何提示。
  const crossSession = ev.type === "permission_request" || ev.type === "permission_resolved";
  if (!crossSession && state && sid && sid !== state.sessionId) return;

  switch (ev.type) {
    case "state":
      renderState(ev.state);
      break;
    case "turn_queued":
    case "turn_start":
      liveTools.clear();
      liveUsageSeen = { input: 0, output: 0, read: 0, create: 0 };
      if (state) {
        state.running = true;
        state.queued = ev.type === "turn_queued";
      }
      renderTurnStatus(true, ev.type === "turn_queued");
      liveText = null;
      break;
    case "thinking_delta": {
      const live = liveAssistant();
      thinkingBlock(live);
      live.thinkingText += ev.text;
      live.dirtyThinking = true;
      scheduleDeltaFlush();
      break;
    }
    case "text_delta": {
      const live = liveAssistant();
      live.text += ev.text;
      live.dirtyText = true;
      scheduleDeltaFlush();
      break;
    }
    case "assistant_message":
      if (state && state.stats) state.stats.turns = (state.stats.turns || 0) + 1; // 实时涨；turn_end 会被权威值覆盖
      if (liveText) {
        if (liveText.text.trim()) liveText.body.innerHTML = md(liveText.text);
        // 光有思考没有正文时，保留折叠块并标记"（无正文）"，而不是留一条空白气泡
        if (liveText.thinking && !liveText.text.trim()) {
          liveText.body.textContent = "（本轮只有推理，没有正文）";
        }
      }
      liveText = null;
      break;
    case "tool_start": {
      const card = toolCard(ev.name, ev.input, null, undefined, ev.id);
      liveTools.set(ev.id, { card, input: ev.input });
      $("transcript").appendChild(card);
      scrollToBottom();
      break;
    }
    case "tool_end": {
      const { card, input } = liveTools.get(ev.id) || {};
      liveTools.delete(ev.id);
      const fresh = toolCard(ev.name, input || {}, ev.result, ev.durationMs, ev.id);
      if (card?.isConnected) {
        if (card.classList.contains("open")) fresh.classList.add("open");
        card.replaceWith(fresh);
      }
      else $("transcript").appendChild(fresh);
      scrollToBottom();
      break;
    }
    case "changes":
      if (state) state.changes = ev.changes;
      break;
    case "todos":
      if (state) state.todos = ev.todos;
      if (activePanel === "todos") renderPanel();
      break;
    case "foreground":
      if (state) {
        state.foreground = ev.foreground || [];
        renderForegroundActions(state.sessionId, state.foreground);
      }
      break;
    case "jobs":
      if (state) state.jobs = ev.jobs;
      if (activePanel === "jobs") renderPanel();
      break;
    case "job_finished":
      if (state) showJobNotice(ev.id + " " + (JOB_STATUS_LABEL[ev.status] || ev.status) +
        (ev.exitCode == null ? "" : " · 退出码 " + ev.exitCode));
      break;
    case "permission_request":
      showPermission(ev);
      break;
    case "permission_resolved":
      hidePermission(ev.id);
      break;
    case "compaction": {
      const label = (ev.applied || []).length ? ev.applied.join("+") : "无需压缩";
      $("transcript").appendChild(
        noticeLine("上下文已压缩（" + label + "）：" + ev.tokensBefore + " → " + ev.tokensAfter + " tokens", "info"),
      );
      break;
    }
    case "subagent_start": {
      // 每个子 Agent 一行，后续进度原地更新，避免刷屏
      const line = noticeLine("子 Agent " + ev.label + "（" + ev.agentType + "）启动", "info");
      line.dataset.subId = ev.id;
      $("transcript").appendChild(line);
      break;
    }
    case "subagent_progress": {
      const line = $("transcript").querySelector('[data-sub-id="' + ev.id + '"]');
      if (line) line.textContent = "子 Agent " + ev.label + " · 第 " + ev.step + " 步 · " + ev.tool;
      break;
    }
    case "subagent_end": {
      const line = $("transcript").querySelector('[data-sub-id="' + ev.id + '"]');
      if (line) line.textContent = "子 Agent " + ev.label + " 结束（" + ev.steps + " 步" + (ev.ok ? "" : "，中止") + "）";
      break;
    }
    case "notice":
      $("transcript").appendChild(noticeLine(noticeText(ev), ev.level));
      break;
    case "done":
      if (ev.reason !== "completed") {
        $("transcript").appendChild(noticeLine("已停止：" + reasonLabel(ev.reason) + (ev.error ? " — " + ev.error : ""), "warn"));
      }
      break;
    case "usage": {
      // 运行中就更新用量（以前只在 turn_end 刷一次）。
      if (!state || !state.stats) break;
      const st = state.stats;
      const now = [ev.totalInput || 0, ev.totalOutput || 0, ev.cacheRead || 0, ev.cacheCreation || 0];
      const prev = [liveUsageSeen.input, liveUsageSeen.output, liveUsageSeen.read, liveUsageSeen.create];
      const keys = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens"];
      for (let i = 0; i < 4; i++) st[keys[i]] = (st[keys[i]] || 0) + Math.max(0, now[i] - prev[i]);
      liveUsageSeen = { input: now[0], output: now[1], read: now[2], create: now[3] };
      if (state.cost) Object.assign(state.cost, { cacheReadTokens: st.cacheReadTokens, cacheCreationTokens: st.cacheCreationTokens });
      renderStatsChip(state);
      break;
    }
    case "timing": {
      // 模型/工具用时、TTFT、步数：每轮结束推一次，同样即时反映。
      if (!state || !state.stats) break;
      Object.assign(state.stats, { modelMs: ev.modelMs, toolMs: ev.toolMs, ttftAvgMs: ev.ttftAvgMs, steps: ev.steps, restored: false });
      if (state.cost) state.cost.tps = ev.tps ?? 0;
      renderStatsChip(state);
      break;
    }
    case "turn_end":
      liveTools.clear();
      liveText = null;
      $("stopBtn").classList.add("hidden");
      $("sendBtn").disabled = false;
      if (ev.state) renderState(ev.state);
      if (ev.skillError) {
        if (draft && !$("input").value && !pendingImages.length) {
          $("input").value = draft.text;
          $("input").dispatchEvent(new Event("input"));
          pendingImages = draft.images;
          renderAttachments();
        }
        notice("指定技能未加载：" + ev.skillError);
      }
      $("input").focus();
      break;
    default:
      break;
  }
}

/* ---------------- 通用确认框 ---------------- */
let confirmHandler = null;

function confirmDialog({ title, text, okLabel, onOk }) {
  $("confirmTitle").textContent = title;
  $("confirmText").textContent = text;
  $("confirmOk").textContent = okLabel || "确定";
  confirmHandler = onOk;
  $("confirmModal").classList.remove("hidden");
  $("confirmCancel").focus();
}

function closeConfirm() {
  confirmHandler = null;
  $("confirmModal").classList.add("hidden");
}

async function runConfirm() {
  const fn = confirmHandler;
  closeConfirm();
  if (fn) await fn();
}

/* 审批弹窗与队列在 permission.js（独立脚本，和 settings.js 同一种拆法）。 */

/* ---------------- drawer / files ---------------- */
async function openFile(relPath) {
  $("drawer").classList.remove("hidden");
  $("drawerTitle").textContent = relPath;
  $("drawerBody").textContent = "加载中…";
  try {
    const r = await fetch("/api/file?path=" + encodeURIComponent(relPath));
    if (!r.ok) throw new Error("HTTP " + r.status);
    const data = await r.json();
    $("drawerBody").textContent = data.binary ? "（二进制文件，" + data.size + " 字节）" : data.content + (data.truncated ? "\n…（已截断）" : "");
  } catch (e) {
    $("drawerBody").textContent = "无法读取：" + (e.message || e);
  }
}
function closeDrawer() {
  $("drawer").classList.add("hidden");
}

/* ---------------- composer / commands ---------------- */
function renderAttachments() {
  const box = $("attachments");
  box.innerHTML = "";
  box.classList.toggle("hidden", pendingImages.length === 0);
  pendingImages.forEach((img, index) => {
    const cell = el("div", "thumb");
    const im = el("img");
    im.src = "data:" + img.mediaType + ";base64," + img.data;
    cell.appendChild(im);
    cell.appendChild(
      button("", "×", () => {
        pendingImages.splice(index, 1);
        renderAttachments();
      }),
    );
    box.appendChild(cell);
  });
}

function addImageFile(file) {
  if (!file || !/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
    notice("只支持 png / jpeg / webp / gif 图片");
    return;
  }
  if (file.size > 6 * 1024 * 1024) {
    notice("图片过大（最大 6MB）");
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    const url = String(reader.result || "");
    const comma = url.indexOf(",");
    if (comma < 0) return;
    pendingImages.push({ mediaType: file.type, data: url.slice(comma + 1), name: file.name });
    renderAttachments();
  };
  reader.readAsDataURL(file);
}

async function send() {
  const input = $("input");
  const text = input.value.trim();
  const images = pendingImages.slice();
  if ((!text && !images.length) || (state && state.running)) return;
  if (text.startsWith("/")) {
    input.value = "";
    await runSlash(text);
    return;
  }
  skillDraft = text.startsWith("$") ? { session: state?.sessionId, text, images } : null;
  input.value = "";
  input.style.height = "auto";
  pendingImages = [];
  renderAttachments();
  await fetch("/api/message", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, images, session: state ? state.sessionId : undefined }),
  }).then(async (res) => {
    if (res.ok) return;
    // 失败必须把内容还回输入框：以前清了输入却不看结果，服务端返回 400/413
    // 时用户的消息和图片就静默消失了。
    skillDraft = null;
    input.value = text;
    pendingImages = images;
    renderAttachments();
    const detail = await res.json().catch(() => ({}));
    notice("发送失败（" + res.status + "）：" + (detail.error || "服务端拒绝了这条消息"));
  }).catch((err) => {
    skillDraft = null;
    input.value = text;
    pendingImages = images;
    renderAttachments();
    notice("发送失败：" + (err && err.message ? err.message : String(err)));
  });
}

async function command(name) {
  const res = await fetch("/api/command", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ command: name, session: state ? state.sessionId : undefined }),
  });
  if (!res.ok) notice("命令执行失败：" + name);
  return res;
}

async function runSlash(text) {
  const cmd = text.slice(1).split(/\s+/)[0];
  // /compact 支持追加关注点，原样透传给摘要器。
  if (cmd === "compact") return command(text.slice(1).trim());
  if (cmd === "clear") return command("clear");
  if (cmd === "undo") return command("undo");
  if (cmd === "new") return newSession(false);
  if (cmd === "fork") return newSession(true);
  if (cmd === "skills") return command("skills");
  return command(text.slice(1).trim());
}

function notice(text) {
  $("transcript").appendChild(noticeLine(text, "info"));
  scrollToBottom();
}

function visiblePolicy(mode, approvalPolicy, autoApproveEdits) {
  return {
    mode: mode === "acceptEdits" || mode === "dontAsk" ? "default" : mode,
    approvalPolicy: mode === "dontAsk" ? "never" : approvalPolicy || "ask",
    autoApproveEdits: mode === "acceptEdits" || !!autoApproveEdits,
  };
}

function modeDescription(mode, sandbox) {
  const hint = {
    default: "普通读取免审批，其他操作按规则处理。",
    plan: "仅开放只读工具。退出规划后恢复原编辑偏好。",
    auto: "本地规则自动识别低风险命令，其他按需审批。",
    bypassPermissions: "常规操作自动批准。强制限制和明确的询问仍生效。",
  };
  return hint[mode] + (sandbox === "read-only" ? " 文件写入已禁用。" : sandbox === "danger-full-access" ? " 系统沙箱已关闭，仍检查分级读取和凭据保护。" : "");
}

function changePolicy(patch) {
  return setSetting({ ...visiblePolicy(state.mode, state.approvalPolicy, state.autoApproveEdits), ...patch });
}

async function setSetting(patch) {
  const response = await fetch("/api/settings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...patch, session: state ? state.sessionId : undefined }),
  });
  if (!response.ok) {
    notice((await response.json().catch(() => ({}))).error || "设置未保存");
    if (state) renderState(state);
  }
}

/* ---------------- command palette ---------------- */
const COMMANDS = [
  { cmd: "/new", desc: "新建会话", run: () => newSession(false) },
  { cmd: "/fork", desc: "复制当前会话（保留上下文）", run: () => newSession(true) },
  { cmd: "/compact", desc: "压缩上下文", run: () => command("compact") },
  { cmd: "/undo", desc: "撤销最近一次文件修改", run: () => command("undo") },
  { cmd: "/clear", desc: "清空当前会话的显示", run: () => command("clear") },
  { cmd: "/skills", desc: "重新扫描技能目录", run: () => command("skills") },
  { cmd: "/files", desc: "打开文件面板", run: () => { activePanel = "files"; renderPanel(); } },
  { cmd: "/todos", desc: "打开待办面板", run: () => { activePanel = "todos"; renderPanel(); } },
  { cmd: "/jobs", desc: "打开后台任务面板", run: () => { activePanel = "jobs"; renderPanel(); } },
  { cmd: "模式：计划", desc: "只读的计划模式", run: () => changePolicy({ mode: "plan" }) },
  { cmd: "模式：自动接受编辑", desc: "文件编辑不再询问", run: () => changePolicy({ mode: "default", autoApproveEdits: true }) },
  { cmd: "模式：默认", desc: "敏感操作前询问", run: () => changePolicy({ mode: "default", autoApproveEdits: false }) },
  { cmd: "沙箱：只读", desc: "禁止写入文件系统", run: () => setSetting({ sandbox: "read-only" }) },
  { cmd: "沙箱：工作区可写", desc: "仅允许写工作区内文件", run: () => setSetting({ sandbox: "workspace-write" }) },
];

let paletteSel = 0;
let paletteItems = COMMANDS;
function openPalette() {
  $("palette").classList.remove("hidden");
  $("paletteInput").value = "";
  paletteSel = 0;
  paletteItems = COMMANDS;
  renderPalette();
  $("paletteInput").focus();
}
function closePalette() {
  $("palette").classList.add("hidden");
}
function renderPalette() {
  const q = $("paletteInput").value.toLowerCase();
  paletteItems = COMMANDS.filter((c) => (c.cmd + " " + c.desc).toLowerCase().includes(q));
  const list = $("paletteList");
  list.innerHTML = "";
  paletteItems.forEach((c, i) => {
    const li = el("li", i === paletteSel ? "sel" : "");
    li.appendChild(el("span", "cmd", c.cmd));
    li.appendChild(el("span", "", c.desc));
    li.addEventListener("click", () => { closePalette(); c.run(); });
    list.appendChild(li);
  });
  if (!paletteItems.length) list.appendChild(el("li", "", "没有匹配的命令"));
}

/* ---------------- boot ---------------- */
function connect() {
  const es = new EventSource("/api/events");
  es.onmessage = (m) => {
    try {
      handleEvent(JSON.parse(m.data));
    } catch (e) {
      console.error("bad event", e);
    }
  };
  es.onerror = () => {
    $("statusDot").className = "dot busy";
    $("brandSub").textContent = "正在重连…";
  };
}

document.addEventListener("DOMContentLoaded", () => {
  $("sendBtn").addEventListener("click", send);
  $("settingsBtn").addEventListener("click", openSettings);
  // 窄窗口下侧栏是覆盖式抽屉：☰ 开关，状态记在 localStorage 里
  const SIDEBAR_KEY = "jys.sidebarOpen";
  const setSidebar = (open) => {
    document.querySelector(".app").classList.toggle("sidebar-open", open);
    try { localStorage.setItem(SIDEBAR_KEY, open ? "1" : "0"); } catch { /* 隐私模式 */ }
  };
  $("sidebarToggle").addEventListener("click", () => {
    setSidebar(!document.querySelector(".app").classList.contains("sidebar-open"));
  });
  try {
    if (localStorage.getItem(SIDEBAR_KEY) === "1") document.querySelector(".app").classList.add("sidebar-open");
  } catch { /* 隐私模式 */ }
  // 选中会话后自动收起，把宽度还给正文
  $("sessionList").addEventListener("click", () => {
    if (window.matchMedia("(max-width: 768px)").matches) setSidebar(false);
  });
  $("statsChip").addEventListener("click", (e) => {
    e.stopPropagation();
    statsOpen = !statsOpen;
    renderStatsChip(state || {});
  });
  document.addEventListener("click", (e) => {
    if (!statsOpen) return;
    const pop = $("statsPop");
    if (pop && !pop.contains(e.target) && e.target !== $("statsChip")) {
      statsOpen = false;
      pop.classList.add("hidden");
    }
  });
  $("workspaceChip").addEventListener("click", () => void openWorkspacePicker());
  $("wsClose").addEventListener("click", closeWorkspacePicker);
  $("wsOpenBtn").addEventListener("click", () => void chooseWorkspace($("wsInput").value));
  $("wsPickBtn").addEventListener("click", () => void chooseWorkspace(wsBrowsePath));
  $("wsWtCreate").addEventListener("click", () => void createWorktreeFromPicker());
  $("wsWtName").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void createWorktreeFromPicker();
    }
  });
  $("wsInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void chooseWorkspace($("wsInput").value);
    }
  });
  $("settingsClose").addEventListener("click", closeSettings);
  $("saveSettingsBtn").addEventListener("click", () => void saveSettings(false));
  $("testConnBtn").addEventListener("click", () => void testConnection());
  $("stopBtn").addEventListener("click", () =>
    fetch("/api/cancel", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: state ? state.sessionId : undefined }) }),
  );
  $("newSessionBtn").addEventListener("click", () => newSession(false));
  $("undoBtn").addEventListener("click", () => command("undo"));
  $("compactBtn").addEventListener("click", () => command("compact"));
  $("drawerClose").addEventListener("click", closeDrawer);
  $("allowBtn").addEventListener("click", () => answer("allow"));
  $("taskBtn").addEventListener("click", () => answer("task"));
  $("alwaysBtn").addEventListener("click", () => answer("always"));
  $("denyBtn").addEventListener("click", () => answer("deny"));
  $("confirmOk").addEventListener("click", () => void runConfirm());
  $("confirmCancel").addEventListener("click", closeConfirm);
  $("confirmModal").addEventListener("click", (e) => {
    if (e.target === $("confirmModal")) closeConfirm();
  });
  $("modeSelect").addEventListener("change", (e) => changePolicy({ mode: e.target.value }));
  $("approvalSelect").addEventListener("change", (e) => changePolicy({ approvalPolicy: e.target.value }));
  $("editsSelect").addEventListener("change", (e) => changePolicy({ autoApproveEdits: e.target.value === "auto" }));
  $("agentModeSelect").addEventListener("change", (e) => setSetting({ agentMode: e.target.value }));
  $("sandboxSelect").addEventListener("change", (e) => setSetting({ sandbox: e.target.value }));
  document.querySelectorAll("#panelTabs button").forEach((b) =>
    b.addEventListener("click", () => {
      activePanel = b.dataset.panel;
      renderPanel();
      if (activePanel === "files" && !fileEntries.length) loadFiles(filesPath);
    }),
  );

  $("attachBtn").addEventListener("click", () => $("fileInput").click());
  $("fileInput").addEventListener("change", (e) => {
    for (const file of e.target.files || []) addImageFile(file);
    e.target.value = "";
  });

  const input = $("input");
  input.addEventListener("paste", (e) => {
    const items = (e.clipboardData && e.clipboardData.items) || [];
    for (const item of items) {
      if (item.type && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          addImageFile(file);
        }
      }
    }
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
  });
  input.addEventListener("input", () => {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 220) + "px";
  });

  $("paletteInput").addEventListener("input", renderPalette);
  $("paletteInput").addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); paletteSel = Math.min(paletteSel + 1, paletteItems.length - 1); renderPalette(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); paletteSel = Math.max(paletteSel - 1, 0); renderPalette(); }
    else if (e.key === "Enter") { e.preventDefault(); const c = paletteItems[paletteSel]; if (c) { closePalette(); c.run(); } }
    else if (e.key === "Escape") closePalette();
  });
  $("palette").addEventListener("click", (e) => { if (e.target === $("palette")) closePalette(); });

  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); openPalette(); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") { e.preventDefault(); newSession(false); }
    else if (e.key === "Escape") {
      if (!$("confirmModal").classList.contains("hidden")) closeConfirm();
      else if (!$("wsModal").classList.contains("hidden")) closeWorkspacePicker();
      else if (!$("settingsModal").classList.contains("hidden")) closeSettings();
      else if (!$("palette").classList.contains("hidden")) closePalette();
      else if (hasPendingPermission()) answer("deny");
      else closeDrawer();
    }
  });

  const panelHash = (location.hash || "").replace("#", "");
  if (["files", "todos", "jobs", "skills", "rules"].includes(panelHash)) {
    activePanel = panelHash;
  }
  const openSettingsHash = panelHash === "settings";
  const openWorkspaceHash = panelHash === "workspace";
  if (panelHash === "stats") statsOpen = true;

  const params = new URLSearchParams(location.search);
  if (params.has("static")) {
    // Dev hook: single snapshot without SSE (used by visual tests).
    fetch("/api/state")
      .then((r) => r.json())
      .then((s) => {
        renderState(s);
        if (openSettingsHash) openSettings();
        if (openWorkspaceHash) void openWorkspacePicker();
        if (params.get("fixture") === "delete") {
          confirmDialog({
            title: "删除对话",
            text: "确定删除「修复登录超时问题」？当前正在使用这个会话，对话记录会从磁盘移除，无法恢复。",
            okLabel: "删除",
            onOk: async () => {},
          });
        }
        if (params.get("fixture") === "permission") {
          showPermission({
            id: "fixture",
            toolName: "Bash",
            input: { command: "git push --force origin main", description: "force push" },
            decision: {
              behavior: "ask",
              reason: "rule_ask",
              message: "project rule requires confirmation.",
              suggestedRule: "Bash(git push *)",
            },
          });
        }
      });
  } else {
    connect();
    // 插件面板：首屏就要知道有哪些（逻辑在 plugins-ui.js，app.js 保持精简）
    if (typeof loadPluginPanels === "function") void loadPluginPanels();
    if (openSettingsHash) setTimeout(() => void openSettings(), 400);
    if (openWorkspaceHash) setTimeout(() => void openWorkspacePicker(), 400);
  }
});
/* ---------------- 设置 ---------------- */
let appConfig = null;

const MODEL_PRESETS = {
  anthropic: ["claude-sonnet-4-5", "claude-opus-4-1", "claude-haiku-4-5"],
  openai: ["gpt-4.1", "gpt-4o", "o3-mini"],
  deepseek: ["deepseek-flash", "deepseek-v4-pro", "deepseek-chat", "deepseek-reasoner"],
  compatible: [],
  mock: ["mock-1"],
};

const PROVIDER_LABEL = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  deepseek: "DeepSeek",
  compatible: "OpenAI 兼容端点",
  mock: "Mock（离线演示）",
};

function baseName(p) {
  const parts = String(p || "").split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || p || "workspace";
}

async function openWorkspacePicker() {
  $("wsModal").classList.remove("hidden");
  $("wsMsg").textContent = "";
  $("wsInput").value = "";
  const data = await (await fetch("/api/workspaces")).json();
  $("wsCurrent").textContent = data.current;
  renderWorkspaceSections(data);
  void refreshWorktrees();
  await browseTo(data.current);
}

function closeWorkspacePicker() {
  $("wsModal").classList.add("hidden");
}

const KIND_LABEL = { git: "git", node: "node", python: "python", dir: "" };

function timeAgo(ts) {
  if (!ts) return "";
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return Math.floor(diff / 60_000) + " 分钟前";
  if (diff < 86_400_000) return Math.floor(diff / 3_600_000) + " 小时前";
  return Math.floor(diff / 86_400_000) + " 天前";
}

function workspaceRow(entry) {
  const row = el("div", "ws-entry");
  const main = el("div", "ws-entry-main");
  const title = el("div");
  title.appendChild(el("span", "ws-name", entry.name));
  if (KIND_LABEL[entry.kind]) {
    const badge = el("span", "pill", KIND_LABEL[entry.kind]);
    badge.style.marginLeft = "6px";
    title.appendChild(badge);
  }
  main.appendChild(title);
  main.appendChild(el("div", "ws-path", entry.path));
  if (!entry.exists) main.appendChild(el("div", "ws-path", "（目录已不存在）"));
  main.addEventListener("click", () => {
    if (!entry.exists) {
      $("wsMsg").textContent = "目录不存在：" + entry.path;
      return;
    }
    void chooseWorkspace(entry.path);
  });
  row.appendChild(main);
  if (entry.at) row.appendChild(el("span", "ws-when", timeAgo(entry.at)));
  const star = button("icon-btn star" + (entry.favorite ? " on" : ""), entry.favorite ? "★" : "☆", () =>
    void toggleFavorite(entry.path, !entry.favorite),
  );
  star.title = entry.favorite ? "取消固定" : "固定为常用路径";
  row.appendChild(star);
  return row;
}

async function toggleFavorite(p, favorite) {
  const res = await fetch("/api/workspaces/favorite", {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ path: p, favorite }),
  });
  if (!res.ok) return;
  renderWorkspaceSections(await res.json());
}

function renderWorkspaceSections(data) {
  const favorites = $("wsFavorites");
  favorites.innerHTML = "";
  const favList = data.favorites || [];
  if (!favList.length) favorites.appendChild(el("div", "panel-empty", "还没有固定路径，点右侧 ☆ 固定一个"));
  for (const entry of favList) favorites.appendChild(workspaceRow(entry));

  const recent = $("wsRecent");
  recent.innerHTML = "";
  const recentList = data.recent || [];
  if (!recentList.length) recent.appendChild(el("div", "panel-empty", "暂无最近记录"));
  for (const entry of recentList) recent.appendChild(workspaceRow(entry));
}

async function browseTo(p) {
  const res = await fetch("/api/browse?path=" + encodeURIComponent(p || ""));
  const data = await res.json();
  wsBrowsePath = data.path || "";

  const crumbs = $("wsCrumbs");
  crumbs.innerHTML = "";
  if (data.roots && data.roots.length) {
    for (const root of data.roots) {
      crumbs.appendChild(button("", root, () => void browseTo(root)));
    }
  }
  if (data.parent) {
    crumbs.appendChild(button("", "..", () => void browseTo(data.parent)));
  }
  crumbs.appendChild(el("span", "", data.path || "此电脑"));

  const dirs = $("wsDirs");
  dirs.innerHTML = "";
  if (data.error) {
    dirs.appendChild(el("div", "panel-empty", data.error));
  }
  for (const d of data.dirs || []) {
    const row = el("div", "ws-dir");
    row.appendChild(el("span", "fi", "▸"));
    row.appendChild(el("span", "", d.name));
    row.addEventListener("click", () => void browseTo(d.path));
    dirs.appendChild(row);
  }
  if (!data.error && !(data.dirs || []).length) {
    dirs.appendChild(el("div", "panel-empty", "没有子目录"));
  }
}

async function chooseWorkspace(path) {
  const target = String(path || "").trim();
  if (!target) {
    $("wsMsg").textContent = "请输入路径或选择一个目录";
    return;
  }
  $("wsMsg").style.color = "var(--muted)";
  $("wsMsg").textContent = "正在打开 " + target + " …";
  const res = await fetch("/api/workspace", {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ path: target }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    $("wsMsg").style.color = "var(--red)";
    $("wsMsg").textContent = data.error || "切换失败";
    return;
  }
  closeWorkspacePicker();
  renderState(data);
}

/* ---------------- 插件管理 ---------------- */
async function refreshPluginList() {
  const box = $("pluginList");
  if (!box) return;
  box.innerHTML = "";
  let data;
  try {
    const response = await fetch("/api/plugins?session=" + encodeURIComponent(appConfig.session));
    data = await response.json();
    if (!response.ok) throw new Error(data.error);
  } catch (e) {
    box.appendChild(el("div", "panel-empty", "读取插件失败：" + (e.message || e)));
    return;
  }
  if (!data.plugins.length) {
    box.appendChild(el("div", "panel-empty", "还没有插件。填个名字点「新建」，或用 jys plugin new <name>。"));
  }
  for (const plugin of data.plugins) {
    const row = el("div", "plugin-row");
    const info = el("div", "plugin-info");
    const title = el("div", "plugin-title");
    title.appendChild(el("span", "ws-name", plugin.name));
    title.appendChild(el("span", "pill", "v" + plugin.version));
    title.appendChild(el("span", "pill", plugin.source === "user" ? "用户级" : "项目级"));
    if (!plugin.enabled) title.appendChild(el("span", "pill", "已停用"));
    info.appendChild(title);
    info.appendChild(el("div", "ws-path", plugin.dir));
    const stats = [];
    if (plugin.tools) stats.push("工具 " + plugin.tools);
    if (plugin.skills) stats.push("技能 " + plugin.skills);
    if (plugin.hooks) stats.push("hook " + plugin.hooks);
    if (plugin.commands?.length) stats.push("命令 " + plugin.commands.join("、"));
    if (plugin.panels) stats.push("面板 " + plugin.panels);
    info.appendChild(el("div", "plugin-meta", stats.length ? stats.join(" · ") : plugin.enabled ? "暂无工具、技能或命令" : "尚未加载"));
    if (plugin.error) info.appendChild(el("div", "plugin-error", plugin.error));
    row.appendChild(info);
    row.appendChild(button("ghost", plugin.enabled ? "停用" : "启用", () => void togglePlugin(plugin)));
    row.appendChild(button("ghost", "打开目录", () => void openPluginDir(plugin.dir)));
    row.appendChild(button("ghost destructive", "卸载", async () => {
      if (!confirm("卸载" + (plugin.source === "user" ? "用户级插件（影响所有项目）" : "项目插件") + " " + plugin.name +
        "？\n" + plugin.dir + "\n原目录将移入同级 .removed-* 备份目录。")) return;
      const result = await callPlugins({ action: "uninstall", dir: plugin.dir, name: plugin.name });
      if (!result) return;
      settingsMessage("已卸载，备份位于 " + result.backup);
      await refreshPluginList();
    }));
    box.appendChild(row);
  }
  for (const err of data.errors || []) {
    box.appendChild(el("div", "plugin-error", "加载失败 " + err.plugin + "：" + err.message));
  }
}

async function callPlugins(body) {
  const session = appConfig.session;
  const res = await fetch("/api/plugins", {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ ...body, session }),
  }).catch(() => null);
  if (!res) { settingsMessage("无法连接插件管理服务。", true); return null; }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    settingsMessage("插件操作失败，" + (data.error || res.status), true);
    return null;
  }
  if (session !== appConfig.session) return null;
  if (data.panels && session === state.sessionId) applyPluginPanels(data.panels);
  return data;
}

async function togglePlugin(plugin) {
  if (!plugin.enabled && !confirm("启用 " + plugin.name + " 将运行插件代码。请确认来源和内容可信。\n" + plugin.dir)) return;
  const data = await callPlugins({ action: "setEnabled", dir: plugin.dir, enabled: !plugin.enabled });
  if (!data) return;
  settingsMessage((plugin.enabled ? "已停用 " : "已启用 ") + plugin.name + (data.errors?.length ? "，请检查加载错误。" : ""), !!data.errors?.length);
  await refreshPluginList();
}

async function reloadPlugins() {
  const data = await callPlugins({ action: "reload" });
  if (!data) return;
  settingsMessage("已加载 " + data.loaded + " 个插件，工具 " + data.tools + " 个，异常 " + data.errors.length + " 个。", !!data.errors.length);
  await refreshPluginList();
}

async function scaffoldPlugin() {
  const input = $("pluginNewName");
  const name = (input.value || "").trim();
  if (!name) {
    settingsMessage("先填一个插件名，例如 acme", true);
    return;
  }
  const data = await callPlugins({ action: "scaffold", name });
  if (!data) return;
  input.value = "";
  settingsMessage("已创建插件 " + name + "，编辑 .harness/plugins/" + name + "/index.ts");
  await refreshPluginList();
}

async function openPluginDir(dir) {
  await callPlugins({ action: "open", dir });
}

/* ---------------- 工作树 ---------------- */
async function refreshWorktrees() {
  const box = $("wsWorktrees");
  if (!box) return;
  let data;
  try {
    data = await (await fetch("/api/worktrees")).json();
  } catch (e) {
    box.innerHTML = "";
    box.appendChild(el("div", "panel-empty", "读取工作树失败：" + (e.message || e)));
    return;
  }
  box.innerHTML = "";
  if (!data.repo) {
    box.appendChild(el("div", "panel-empty", "当前工作区不是 git 仓库，无法使用工作树。"));
    return;
  }
  box.appendChild(el("div", "plugin-meta", "仓库：" + data.repo));
  for (const wt of data.worktrees) {
    const row = el("div", "ws-entry");
    const main = el("div", "ws-entry-main");
    const title = el("div");
    title.appendChild(el("span", "ws-name", wt.branch));
    if (wt.isMain) {
      const badge = el("span", "pill", "主工作树");
      badge.style.marginLeft = "6px";
      title.appendChild(badge);
    }
    if (wt.sessions) {
      const badge = el("span", "pill", "会话 " + wt.sessions);
      badge.style.marginLeft = "6px";
      title.appendChild(badge);
    }
    if (wt.dirty) {
      const badge = el("span", "pill", "未提交 " + wt.dirty);
      badge.style.marginLeft = "6px";
      badge.style.color = "var(--red)";
      title.appendChild(badge);
    }
    main.appendChild(title);
    main.appendChild(el("div", "ws-path", wt.path));
    main.addEventListener("click", () => void chooseWorkspace(wt.path));
    row.appendChild(main);
    if (!wt.isMain) {
      row.appendChild(button("icon-btn", "×", () => void removeWorktreeFromPicker(wt)));
    }
    box.appendChild(row);
  }
}

async function createWorktreeFromPicker() {
  const input = $("wsWtName");
  const criteria = $("wsWtRequirements");
  const requirements = (criteria?.value || "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const name = (input.value || "").trim();
  if (!name) {
    notice("先填一个任务名，例如 fix-login");
    return;
  }
  const res = await fetch("/api/worktrees", {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ action: "create", name, requirements, base: (($("wsWtBase") || {}).value || "").trim() || undefined }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    notice("创建工作树失败：" + (data.error || res.status));
    return;
  }
  input.value = "";
  if (criteria) criteria.value = "";
  closeWorkspacePicker();
  if (data.state) renderState(data.state);
  notice("已创建并切换到工作树 " + data.branch + (data.copied && data.copied.length ? "（已复制 " + data.copied.join(", ") + "）" : ""));
}

async function postRemove(wt, force) {
  const res = await fetch("/api/worktrees", {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ action: "remove", path: wt.path, force }),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, data };
}

function afterRemoved(wt, data) {
  if (data.state) renderState(data.state);
  notice("已删除工作树 " + wt.branch);
  void refreshWorktrees();
}

async function removeWorktreeFromPicker(wt) {
  confirmDialog({
    title: "删除工作树",
    text: "确定删除工作树「" + wt.branch + "」？目录会被移除，已提交到分支的内容不受影响。",
    okLabel: "删除",
    onOk: async () => {
      // 先按"干净删除"走：有未提交改动时 git 会拒绝，而不是静默丢弃。
      const first = await postRemove(wt, false);
      if (first.ok) {
        afterRemoved(wt, first.data);
        return;
      }
      const reason = String(first.data.error || "");
      const dirty = /modified|untracked|clean|dirty|改动|未跟踪/i.test(reason);
      if (!dirty) {
        notice("删除失败：" + (reason || "未知错误"));
        return;
      }
      // 只有确认了"确实要丢弃改动"才走 force。
      confirmDialog({
        title: "工作树有未提交的改动",
        text:
          "「" + wt.branch + "」里有未提交或未跟踪的文件（含 .harness 运行数据）。" +
          "继续删除会丢失这些改动；已提交到分支的内容不受影响。",
        okLabel: "仍然删除",
        onOk: async () => {
          const forced = await postRemove(wt, true);
          if (!forced.ok) {
            notice("删除失败：" + (forced.data.error || "未知错误"));
            return;
          }
          afterRemoved(wt, forced.data);
        },
      });
    },
  });
}

/* ---------------- 统计浮层 ---------------- */
let statsOpen = false;

function renderStatsPop(state) {
  const pop = $("statsPop");
  if (!pop) return;
  pop.classList.toggle("hidden", !statsOpen);
  if (!statsOpen) return;
  const c = state.context || { used: 0, max: 0, system: 0, tools: 0, messages: 0 };
  const k = state.cost || {};
  const total = (k.cacheReadTokens || 0) + (k.cacheCreationTokens || 0) + (state.stats ? state.stats.inputTokens : 0) + (state.stats ? state.stats.outputTokens : 0);
  const pct = (n) => (total > 0 ? ((n / total) * 100).toFixed(0) : "0") + "%";
  const seg = (n, cls) => {
    const w = c.used > 0 ? (n / c.used) * 100 : 0;
    return "<span class=\"" + cls + "\" style=\"width:" + w.toFixed(2) + "%\"></span>";
  };
  const fmt = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n));
  const dur = (ms) => {
    if (!ms || ms < 1000) return (ms || 0) + "ms";
    const s = Math.round(ms / 1000);
    if (s < 60) return s + " 秒";
    const m = Math.floor(s / 60);
    const rest = s % 60;
    if (m < 60) return m + " 分 " + rest + " 秒";
    return Math.floor(m / 60) + " 小时 " + (m % 60) + " 分";
  };
  const st = state.stats || {};
  pop.innerHTML =
    "<h5><span>会话统计</span><span>" + (st.turns || 0) + " 轮 " + (st.steps || 0) + " 步</span></h5>" +
    "<div class=\"stats-row\"><span>模型用时</span><b>" + (st.restored ? "—" : dur(st.modelMs)) + "</b></div>" +
    "<div class=\"stats-row\"><span>工具调用用时</span><b>" + (st.restored ? "—" : dur(st.toolMs)) + "</b></div>" +
    "<div class=\"stats-row\"><span>首 token 平均（TTFT）</span><b>" + (st.restored ? "—" : dur(st.ttftAvgMs)) + "</b></div>" +
    "<div class=\"stats-row\"><span>本轮输出速度（TPS）</span><b>" + (st.restored ? "—" : (k.tps || 0) + " tok/s") + "</b></div>" +
    "<div class=\"stats-sep\"></div>" +
    "<h5><span>Token 用量</span><span>" + fmt(total) + " tok</span></h5>" +
    "<div class=\"stats-row\"><span>缓存命中</span><b>" + pct(k.cacheReadTokens || 0) + "</b></div>" +
    "<div class=\"stats-row\"><span>缓存读取</span><b>" + fmt(k.cacheReadTokens || 0) + "</b></div>" +
    "<div class=\"stats-row\"><span>未缓存输入</span><b>" + fmt(state.stats ? state.stats.inputTokens : 0) + "</b></div>" +
    "<div class=\"stats-row\"><span>输出</span><b>" + fmt(state.stats ? state.stats.outputTokens : 0) + "</b></div>" +
    "<div class=\"stats-sep\"></div>" +
    "<h5><span>上下文已用</span><span>" + (c.max ? ((c.used / c.max) * 100).toFixed(0) + "%" : "—") + " · " + fmt(c.used) + " / " + fmt(c.max) + "</span></h5>" +
    "<div class=\"stats-bar\">" + seg(c.system, "s-system") + seg(c.tools, "s-tools") + seg(c.messages, "s-msg") + "</div>" +
    "<div class=\"stats-row\"><span>系统提示词</span><b>" + fmt(c.system) + "</b></div>" +
    "<div class=\"stats-row\"><span>工具定义</span><b>" + fmt(c.tools) + "</b></div>" +
    "<div class=\"stats-row\"><span>对话消息</span><b>" + fmt(c.messages) + "</b></div>" +
    "<div class=\"stats-sep\"></div>" +
    "<div class=\"stats-row\"><span>轮次 / 工具调用</span><b>" + (state.stats ? state.stats.turns : 0) + " / " + (state.stats ? state.stats.toolCalls : 0) + "</b></div>" +
    (() => {
      // 工具失败画像：哪个工具最不靠谱，比总数更有用
      const byTool = (st.toolStats || {});
      const entries = Object.entries(byTool).filter(([, v]) => v && v.errors > 0);
      if (!entries.length) return "";
      entries.sort((a, b) => b[1].errors - a[1].errors);
      const worst = entries[0];
      return "<div class=\"stats-row\"><span>失败最多的工具</span><b>" + esc(worst[0]) + " " + worst[1].errors + "/" + worst[1].calls + "</b></div>";
    })();
}

function renderStatsChip(state) {
  const chip = $("statsChip");
  if (!chip) return;
  const c = state.context || { used: 0, max: 0 };
  const hit = state.cost && state.cost.cacheHitRate ? Math.round(state.cost.cacheHitRate * 100) : 0;
  const used = c.max ? Math.round((c.used / c.max) * 100) : 0;
  chip.textContent = "上下文 " + used + "% · 缓存 " + hit + "%";
  renderStatsPop(state);
}
