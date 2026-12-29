/**
 * 设置面板（从 app.js 拆出）。
 *
 * 为什么拆：它是独立的一块 UI（表单构造 + 收集 + 保存），
 * 和会话流/事件渲染没有任何耦合。放在同一个文件里只会让两个人都难读。
 * 两个文件都是经典脚本，顶层函数共享全局作用域，加载顺序由 index.html 保证。
 */
function field(labelText, control) {
  const row = el("div", "form-row");
  const label = el("label", "", labelText);
  const id = control.id || control.querySelector("input, select")?.id;
  if (id) label.htmlFor = id;
  row.appendChild(label);
  row.appendChild(control);
  return row;
}

function input(id, value, type, placeholder) {
  const node = el("input");
  node.id = id;
  node.type = type || "text";
  node.value = value === undefined || value === null ? "" : String(value);
  if (placeholder) node.placeholder = placeholder;
  return node;
}

let settingsPage = "general";
function settingsMessage(message, error = false) {
  $("settingsMsg").style.color = error ? "var(--red)" : "var(--muted)";
  $("settingsMsg").textContent = message;
}

function showSettingsPage(page) {
  settingsPage = page;
  for (const tab of $("settingsTabs").children) tab.setAttribute("aria-pressed", String(tab.dataset.page === page));
  for (const block of $("settingsBody").children) {
    const group = block.dataset.page || (block.dataset.pluginSlot ? "plugins" : "general");
    block.classList.toggle("hidden", group !== page);
  }
  $("settingsBody").scrollTop = 0;
  $("testConnBtn").classList.toggle("hidden", page !== "general");
  $("saveSettingsBtn").classList.toggle("hidden", page !== "general");
  settingsMessage(page === "general" ? "" : appConfig.workspace);
  if (page === "skills") void refreshSkillManager();
  if (page === "plugins") void refreshPluginList();
}

async function openSettings(page = "general") {
  settingsPage = typeof page === "string" ? page : "general";
  $("settingsModal").classList.remove("hidden");
  $("settingsMsg").textContent = "加载中…";
  $("settingsBody").innerHTML = "";
  $("settingsTabs").replaceChildren();
  try {
    const id = state?.sessionId;
    const res = await fetch("/api/config" + (id ? "?session=" + encodeURIComponent(id) : ""));
    if (!res.ok) throw new Error("会话已变化，请重新打开设置。");
    appConfig = await res.json();
    renderSettings(appConfig);
    // 启用/禁用插件后立刻反映到侧栏（面板清单随 config 一起刷新）
    if (typeof applyPluginPanels === "function") applyPluginPanels(appConfig.panels);
  } catch (e) {
    $("settingsMsg").textContent = "读取配置失败：" + (e.message || e);
  }
}

function closeSettings() {
  $("settingsModal").classList.add("hidden");
}

function renderSettings(cfg) {
  const body = $("settingsBody");
  body.innerHTML = "";
  $("settingsTabs").replaceChildren();
  for (const [page, title] of [["general", "模型与权限"], ["mcp", "MCP"], ["skills", "技能"], ["plugins", "插件"]]) {
    const tab = button("ghost", title, () => showSettingsPage(page));
    tab.dataset.page = page;
    $("settingsTabs").appendChild(tab);
  }

  // ---- 当前生效 ----
  const active = el("div", "form-hint");
  active.style.margin = "0 0 12px 0";
  active.textContent = "当前生效：" + cfg.active.model + "（" + (PROVIDER_LABEL[cfg.active.provider] || cfg.active.provider) + "）";
  body.appendChild(active);

  // ---- 模型接入 ----
  const modelSection = el("div", "settings-section");
  modelSection.appendChild(el("h4", "", "模型接入"));

  const providerSel = el("select");
  providerSel.id = "cfgProvider";
  for (const [value, label] of Object.entries(PROVIDER_LABEL)) {
    const opt = el("option", "", label);
    opt.value = value;
    providerSel.appendChild(opt);
  }
  providerSel.value = cfg.model.provider;
  modelSection.appendChild(field("服务商", providerSel));

  const modelInput = input("cfgModel", cfg.model.model);
  modelSection.appendChild(field("Base URL", input("cfgBaseUrl", cfg.model.baseUrl)));

  const keyInput = input("cfgApiKey", "", "password");
  keyInput.placeholder = cfg.key.present
    ? "已配置 " + cfg.key.hint + "（留空表示不修改）"
    : "粘贴 API Key";
  modelSection.appendChild(field("API Key", keyInput));

  const keyHint = el("div", "form-hint");
  if (cfg.key.present) {
    keyHint.textContent =
      "密钥来源：" +
      (cfg.key.from === "secrets" ? "本机 secrets.json" : "环境变量") +
      "。密钥只保存在 ~/.jysharness/secrets.json，不会写进项目文件。";
  } else {
    keyHint.textContent = "未检测到密钥。填写后保存到本机，不会写进项目文件。";
  }
  modelSection.appendChild(keyHint);

  const catalogArea = el("div");
  modelSection.appendChild(catalogArea);
  const windowInput = input("cfgWindow", cfg.model.windowOverride || "", "number", "自动按模型推断");
  windowInput.min = "0";
  windowInput.step = "1";
  windowInput.addEventListener("input", () => { windowInput.dataset.edited = "true"; });
  modelSection.appendChild(field("上下文窗口", windowInput));
  const windowHint = el("div", "form-hint");
  const updateWindow = () => {
    const same = providerSel.value === cfg.model.provider && modelInput.value.trim() === cfg.model.model;
    windowInput.value = same && cfg.model.windowOverride ? String(cfg.model.windowOverride) : "";
    delete windowInput.dataset.edited;
    windowHint.textContent = (same
      ? "当前窗口 " + cfg.model.contextWindow.toLocaleString("zh-CN") + " Token，超过 " +
        cfg.model.trigger.toLocaleString("zh-CN") + " Token 自动尝试压缩。"
      : "保存后按新模型的窗口自动调整压缩时机。") +
      "清空后保存可恢复自动设置。";
  };
  modelSection.appendChild(windowHint);

  const scopeSel = el("select");
  scopeSel.id = "cfgScope";
  const scopeUser = el("option", "", "本机（推荐，不进版本库）");
  scopeUser.value = "user";
  const scopeWs = el("option", "", "当前项目（.jysharness/settings.json）");
  scopeWs.value = "workspace";
  scopeSel.appendChild(scopeUser);
  scopeSel.appendChild(scopeWs);
  const scopeField = field("保存位置", scopeSel);
  modelSection.appendChild(scopeField);
  body.appendChild(modelSection);

  // ---- 行为 ----
  const behavior = el("div", "settings-section");
  behavior.appendChild(el("h4", "", "权限与行为"));

  const policy = visiblePolicy(cfg.behavior.permissionMode, cfg.behavior.approvalPolicy, cfg.behavior.autoApproveEdits);
  function policyField(id, label, originalId, selected) {
    const control = $(originalId).cloneNode(true);
    control.id = id;
    control.disabled = false;
    control.removeAttribute("title");
    control.value = selected;
    behavior.appendChild(field(label, control));
    return control;
  }
  const modeSel = policyField("cfgMode", "权限模式", "modeSelect", policy.mode);
  const editSel = policyField("cfgEdits", "普通文件编辑", "editsSelect", policy.autoApproveEdits ? "auto" : "ask");
  policyField("cfgApproval", "需要确认时", "approvalSelect", policy.approvalPolicy);
  const sbSel = policyField("cfgSandbox", "文件沙箱", "sandboxSelect", cfg.behavior.sandboxMode);
  const policyHint = el("p", "muted small");
  function refreshPolicy() {
    editSel.disabled = modeSel.value === "plan" || modeSel.value === "bypassPermissions" || sbSel.value === "read-only";
    policyHint.textContent = modeDescription(modeSel.value, sbSel.value) + " 修改权限或沙箱会清除临时授权。";
  }
  modeSel.addEventListener("change", refreshPolicy);
  sbSel.addEventListener("change", refreshPolicy);
  refreshPolicy();
  behavior.appendChild(policyHint);

  behavior.appendChild(field("最大轮次", input("cfgMaxTurns", cfg.behavior.maxTurns, "number")));
  modelSection.insertBefore(field("单次输出上限", input("cfgMaxTokens", cfg.behavior.maxTokens, "number")), scopeField);
  behavior.appendChild(field("temperature", input("cfgTemp", cfg.behavior.temperature, "number")));

  // 推理强度：只对支持 reasoning_effort 的推理模型有意义（DeepSeek 等），留空用端点默认。
  const effortSel = el("select");
  effortSel.id = "cfgEffort";
  for (const [v, l] of [
    ["", "默认（端点决定）"],
    ["none", "none｜关闭"],
    ["minimal", "minimal｜最低"],
    ["low", "low｜低"],
    ["medium", "medium｜中"],
    ["high", "high"],
    ["xhigh", "xhigh"],
    ["ultra", "ultra"],
    ["max", "max｜最高"],
  ]) {
    const o = el("option", "", l);
    o.value = v;
    effortSel.appendChild(o);
  }
  effortSel.value = cfg.behavior.reasoningEffort || "";
  modelSection.insertBefore(field("推理强度", effortSel), scopeField);
  const fbInput = input("cfgFallback", cfg.behavior.fallbackModel || "", "text");
  fbInput.placeholder = "主模型不可用时切换到（留空=不启用）";
  behavior.appendChild(field("备用模型", fbInput));

  const subCb = el("input");
  subCb.type = "checkbox";
  subCb.id = "cfgSubagent";
  subCb.checked = cfg.behavior.enableSubagent;
  const subWrap = el("div", "form-inline");
  subWrap.appendChild(subCb);
  subWrap.appendChild(el("span", "small muted", "允许模型派生子 Agent"));
  behavior.appendChild(field("子 Agent", subWrap));
  const count = input("cfgMaxDelegations", cfg.behavior.maxDelegations ?? 8, "number");
  const budget = input("cfgTaskTokens", cfg.behavior.taskTokenBudget || "", "number", "自动");
  for (const control of [count, budget]) {
    control.min = "0";
    control.step = "1";
    control.addEventListener("input", () => { control.dataset.edited = "1"; });
  }
  behavior.appendChild(field("每次委派上限", count));
  behavior.appendChild(field("任务 Token 预算", budget));
  behavior.appendChild(el("p", "muted small", "每条用户消息重新计数，委派次数填 0 可禁止新委派。预算累计主、子 Agent 输入和输出，含缓存。留空或填 0 时自动为主任务保留额度，累计达到 50 万 Token 后只允许主任务继续。"));
  body.appendChild(behavior);

  // ---- MCP ----
  const mcpSection = el("div", "settings-section");
  mcpSection.dataset.page = "mcp";
  mcpSection.appendChild(el("h4", "", "MCP 服务器"));
  mcpSection.appendChild(el("p", "muted small", "新增或修改后先保存，再逐个授权。仅信任已核实的来源。本地命令以你的系统身份运行，不受终端沙箱限制。HTTP 令牌保存在用户密钥文件。图片会进入会话并发送给模型。"));
  const scopeMcp = scopeSel.cloneNode(true);
  scopeMcp.id = "cfgMcpScope";
  const fixed = cfg.mcpScope === "local";
  if (fixed) {
    const option = el("option", "", "项目本地配置（只读）");
    option.value = cfg.mcpScope;
    scopeMcp.appendChild(option);
  }
  scopeMcp.value = cfg.mcpScope || "user";
  scopeMcp.disabled = fixed || cfg.mcpScope === "workspace";
  mcpSection.appendChild(field("保存位置", scopeMcp));
  const mcpList = el("div");
  mcpList.id = "cfgMcpList";
  for (const server of cfg.mcpServers) mcpList.appendChild(mcpRow(server));
  mcpSection.appendChild(mcpList);
  mcpList.addEventListener("input", () => { mcpList.dataset.edited = "1"; });
  scopeMcp.onchange = () => { mcpList.dataset.edited = "1"; };
  const addBtn = button("ghost", "+ 本地命令", () => {
    mcpList.appendChild(mcpRow({ name: "", command: "", args: [], env: {} }));
  });
  mcpSection.appendChild(addBtn);
  mcpSection.appendChild(button("ghost", "+ Streamable HTTP", () => {
    mcpList.appendChild(mcpRow({ name: "", url: "" }));
  }));
  mcpSection.appendChild(button("ghost", "保存设置并重连", async () => {
    if (appConfig.mcpScope === "user" && scopeMcp.value === "workspace" && appConfig.mcpServers.length &&
        !confirm("将当前整个 MCP 列表写入项目配置？命令和参数可能随项目提交，原本机配置中的环境变量不会复制。")) return;
    mcpList.dataset.edited = "1";
    await saveSettings(false, null, true);
  }));
  if (fixed) {
    for (const control of mcpSection.querySelectorAll(".mcp-row > input, .mcp-images, .mcp-row > button, :scope > button"))
      control.disabled = true;
  }
  body.appendChild(mcpSection);
  const skillSection = el("div", "settings-section");
  skillSection.dataset.page = "skills";
  skillSection.id = "skillManager";
  body.appendChild(skillSection);

  // ---- 插件 ----
  const pluginSection = el("div", "settings-section");
  pluginSection.id = "pluginSettingsHost";
  pluginSection.dataset.page = "plugins";
  pluginSection.appendChild(el("h4", "", "插件"));
  const pluginNote = el("div", "form-hint");
  pluginNote.style.margin = "0 0 8px 0";
  pluginNote.textContent =
    "项目插件放在 .harness/plugins/ 下。启用/停用或重新加载后立即对当前会话生效；修改 index.ts 后需要点「重新加载」。";
  pluginSection.appendChild(pluginNote);
  const installRow = el("div", "form-inline extension-actions");
  const source = input("pluginSource", "", "text", "本地插件目录绝对路径或 https://github.com/作者/仓库");
  installRow.append(source, button("primary", "安装到项目", async event => {
    const value = source.value.trim();
    if (!value) return settingsMessage("请填写插件来源。", true);
    if (!confirm("安装到 " + cfg.workspace + "？安装后保持停用。\n" + value)) return;
    const btn = event.currentTarget;
    btn.disabled = true;
    settingsMessage("正在安装插件…");
    try {
      if (!await callPlugins({ action: "install", source: value })) return;
      source.value = "";
      settingsMessage("安装完成，默认停用。请先核对目录和代码，再启用。");
      await refreshPluginList();
    } finally { btn.disabled = false; }
  }));
  pluginSection.appendChild(installRow);

  const pluginList = el("div", "plugin-list");
  pluginList.id = "pluginList";
  pluginList.appendChild(el("div", "panel-empty", "加载中…"));
  pluginSection.appendChild(pluginList);

  const pluginRow = el("div", "form-inline");
  const scaffoldInput = el("input");
  scaffoldInput.id = "pluginNewName";
  scaffoldInput.placeholder = "新插件名，如 acme";
  pluginRow.appendChild(scaffoldInput);
  pluginRow.appendChild(
    button("ghost", "新建", () => {
      void scaffoldPlugin();
    }),
  );
  pluginRow.appendChild(
    button("ghost", "重新加载并检查", () => {
      void reloadPlugins();
    }),
  );
  pluginSection.appendChild(pluginRow);
  body.appendChild(pluginSection);

  showSettingsPage(settingsPage);

  mountModelCatalog(cfg, catalogArea, providerSel, modelInput, keyInput, updateWindow);
  const refreshKeyHint = () => {
    keyHint.textContent = "密钥按服务商保存。切换地址后，请使用该地址对应的密钥。";
  };
  providerSel.addEventListener("change", refreshKeyHint);
  $("cfgBaseUrl").addEventListener("input", refreshKeyHint);
}

async function refreshSkillManager(rescan = false) {
  const box = $("skillManager");
  const session = appConfig.session;
  if (!box) return;
  try {
    if (rescan) {
      const res = await fetch("/api/command", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ session, command: "skills" }) });
      if (!res.ok) throw new Error("重新扫描失败");
    }
    const res = await fetch("/api/state?session=" + encodeURIComponent(session));
    if (!res.ok) throw new Error("会话已关闭");
    const snapshot = await res.json();
    box.replaceChildren(el("h4", "", "项目技能"),
      el("p", "muted small", "导入单个 Markdown 文件，保存后需审核。用户技能和插件技能可使用，不能在此编辑。"));
    renderSkills(box, snapshot, true);
    if (rescan) settingsMessage("已重新扫描。");
  } catch (err) { settingsMessage(err.message, true); }
}

function editMarkdown(update, content, skill) {
  const dialog = el("dialog", "modal skill-editor");
  dialog.addEventListener("keydown", event => event.stopPropagation());
  const editor = el("textarea");
  editor.setAttribute("aria-label", "技能 Markdown");
  editor.value = content;
  editor.spellcheck = false;
  const actions = el("div", "form-inline");
  const status = el("div", "plugin-error");
  actions.append(button("ghost", "取消", () => dialog.close()), button("primary", "保存到项目", async event => {
    if (skill && !confirm("保存该文件？版本变化后需重新审核，当前工作区进行中的任务将停止。")) return;
    const btn = event.currentTarget;
    btn.disabled = true;
    const result = await update(skill ? "edit" : "create", skill ? [skill.revision] : [], editor.value);
    if (result) dialog.close();
    else status.textContent = $("settingsMsg").textContent;
    btn.disabled = false;
  }));
  dialog.append(el("h3", "", skill ? "编辑 " + skill.file : "新建项目技能"),
    el("p", "muted small", "文件头必须包含 name。仅手动指定可写 disable-model-invocation: true；仅允许模型选择可写 user-invocable: false。二选一或都不填。请勿写入密钥。"), editor, status, actions);
  document.body.appendChild(dialog);
  dialog.onclose = () => dialog.remove();
  dialog.showModal();
  editor.focus();
}

function skillEditor(body, update) {
  const file = el("input", "hidden");
  file.type = "file";
  file.accept = ".md,.markdown";
  file.onchange = async () => {
    const selected = file.files[0];
    file.value = "";
    if (!selected) return;
    if (selected.size > 512 * 1024) return settingsMessage("文件超过 512 KiB。", true);
    try { editMarkdown(update, await selected.text()); }
    catch { settingsMessage("文件读取失败。", true); }
  };
  body.append(file, button("primary", "新建技能", () =>
    editMarkdown(update, "---\nname: my-skill\ndescription: 说明何时使用这个技能\n---\n\n在这里填写操作步骤。\n")),
    button("ghost", "导入 Markdown", () => file.click()));
}

function skillActions(row, skill, update) {
  row.append(button("ghost", "编辑", async () => {
    const result = await update("editor", [skill.revision]);
    if (result) editMarkdown(update, result.content, skill);
  }), button("ghost destructive", "移除", async () => {
    if (confirm("移除 " + skill.file + "？原文件会在原目录改名备份，同一工作区进行中的任务将停止。"))
      await update("remove", [skill.revision]);
  }));
}

function mcpRow(server) {
  const row = el("div", "mcp-row");
  row.originalServer = server;
  const name = input("", server.name, "text", "名称");
  name.className = "mcp-name";
  const http = server.url !== undefined;
  const command = input("", http ? server.url : server.command, "text", http ? "http://127.0.0.1:8791/mcp" : "命令，如 node");
  command.className = "mcp-command";
  const args = http ? input("", "", "password", server.auth ? "令牌已保存，留空保留" : "Bearer 令牌（可选）")
    : input("", (server.args || []).join(" "), "text", "参数，空格分隔或 JSON 数组");
  if (http) args.autocomplete = "new-password";
  args.className = "mcp-args";
  row.appendChild(name);
  row.appendChild(command);
  row.appendChild(args);
  row.appendChild(
    button("icon-btn", "×", () => {
      row.parentElement.dataset.edited = "1";
      row.remove();
    }),
  );
  const label = el("label", "form-inline muted small", (http ? "HTTP" : "stdio") + " · 发送图片给模型");
  label.style.gridColumn = "1 / -1";
  const images = input("", "", "checkbox");
  images.className = "mcp-images";
  images.checked = !!server.images;
  label.prepend(images);
  row.appendChild(label);
  if (server.revision) {
    const trust = el("div", "form-inline muted small");
    trust.style.gridColumn = "1 / -1";
    const hints = input("", "", "checkbox");
    hints.addEventListener("input", event => event.stopPropagation());
    hints.checked = !!server.readOnlyHints;
    hints.disabled = server.trusted;
    const hintLabel = el("label", "form-inline", "信任只读声明（允许免审批、并发和重试）");
    hintLabel.prepend(hints);
    trust.append(el("span", "", server.trusted ? "已授权" : "待授权"), hintLabel, button("ghost", server.trusted ? "撤销授权" : "授权并连接", async () => {
      if ($("cfgMcpList").dataset.edited) {
        $("settingsMsg").textContent = "请先保存更改，再确认已保存的服务。";
        return;
      }
      const details = http ? server.url : JSON.stringify([server.command, ...server.args]) +
        "\n目录 " + (server.cwd || appConfig.workspace) + "\n环境变量名 " + (server.envNames.join(", ") || "无");
      const access = http ? "操作由 HTTP 服务执行，实际权限由服务端控制。" : "此命令以你的系统身份运行，工作目录不限制文件访问范围。";
      if (!server.trusted && !confirm("允许在本工作区连接 " + server.name + "？\n" + details + "\n" + access +
          (hints.checked ? "\n将信任此服务的只读声明。" : ""))) return;
      await saveSettings(false, { name: server.name, revision: server.revision,
        allow: !server.trusted, readOnlyHints: hints.checked });
    }));
    if (server.trusted) trust.appendChild(button("ghost", "测试连接", async event => {
      if ($("cfgMcpList").dataset.edited) return settingsMessage("请先保存 MCP 修改。", true);
      const btn = event.currentTarget;
      btn.disabled = true;
      settingsMessage("正在检查 " + server.name + "…");
      try {
        const res = await fetch("/api/mcp/test", { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ session: appConfig.session, name: server.name, revision: server.revision }) });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        settingsMessage(server.name + " 连接正常，发现 " + data.count + " 个工具，耗时 " + data.ms + " ms。");
      } catch (err) { settingsMessage("连接失败，" + err.message, true); }
      finally { btn.disabled = false; }
    }));
    row.appendChild(trust);
  }
  return row;
}

function collectMcpSettings() {
  return [...document.querySelectorAll("#cfgMcpList .mcp-row")].map(row => {
    const prev = row.originalServer;
    const name = row.querySelector(".mcp-name").value.trim();
    const images = row.querySelector(".mcp-images").checked;
    const command = row.querySelector(".mcp-command").value.trim();
    const value = row.querySelector(".mcp-args").value.trim();
    if (prev.url !== undefined) return { name, images, url: command, token: value, auth: prev.auth };
    const args = value === (prev.args || []).join(" ") ? prev.args || []
      : value.startsWith("[") ? JSON.parse(value) : value ? value.split(/\s+/) : [];
    return { name, images, command, args, cwd: prev.cwd };
  });
}

function collectSettings() {
  const payload = {
    session: appConfig.session,
    scope: $("cfgScope").value,
    provider: $("cfgProvider").value,
    model: $("cfgModel").value.trim(),
    baseUrl: $("cfgBaseUrl").value.trim(),
    permissionMode: $("cfgMode").value,
    approvalPolicy: $("cfgApproval").value,
    autoApproveEdits: $("cfgEdits").value === "auto",
    sandboxMode: $("cfgSandbox").value,
    maxTurns: Number($("cfgMaxTurns").value),
    ...($("cfgMaxDelegations").dataset.edited ? { maxDelegations: Number($("cfgMaxDelegations").value) } : {}),
    ...($("cfgTaskTokens").dataset.edited ? { taskTokenBudget: Number($("cfgTaskTokens").value) } : {}),
    maxTokens: Number($("cfgMaxTokens").value),
    temperature: Number($("cfgTemp").value),
    reasoningEffort: $("cfgEffort") ? $("cfgEffort").value : "",
    fallbackModel: ($("cfgFallback") && $("cfgFallback").value.trim()) || "",
    ...($("cfgWindow").dataset.edited ? { contextWindow: Number($("cfgWindow").value) } : {}),
    enableSubagent: $("cfgSubagent").checked,
  };
  const apiKey = $("cfgApiKey").value.trim();
  if (apiKey) payload.apiKey = apiKey;
  return payload;
}

async function saveSettings(silent, mcpTrust, mcpOnly = false) {
  if (!mcpTrust && !mcpOnly && $("cfgMcpList")?.dataset.edited) {
    settingsMessage("MCP 有未保存的修改，请先切到 MCP 页保存或重新打开设置放弃修改。", true);
    return false;
  }
  // 收集阶段就可能抛（表单被上一次失败的渲染清空过）：要给出可读的提示并自愈，
  // 而不是让 TypeError 冒到控制台、界面停在"保存中…"或者假装已保存。
  let payload;
  try {
    payload = mcpTrust ? { session: appConfig.session, mcpTrust }
      : mcpOnly ? { session: appConfig.session, scope: $("cfgMcpScope").value, mcpServers: collectMcpSettings() }
      : collectSettings();
  } catch (e) {
    $("settingsMsg").style.color = "var(--red)";
    $("settingsMsg").textContent = "请检查设置和 MCP 参数（" + (e.message || e) + "）";
    return false;
  }
  $("settingsMsg").textContent = "保存中…";
  const res = await fetch("/api/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    $("settingsMsg").textContent = "保存失败：" + (data.error || res.status);
    $("settingsMsg").style.color = "var(--red)";
    return false;
  }
  if (data.config) {
    appConfig = data.config;
    if (mcpTrust || mcpOnly) {
      const list = $("cfgMcpList");
      list.replaceChildren(...appConfig.mcpServers.map(mcpRow));
      $("cfgMcpScope").value = appConfig.mcpScope;
      $("cfgMcpScope").disabled = appConfig.mcpScope !== "user";
      if (appConfig.mcpScope === "local") {
        for (const control of list.querySelectorAll(".mcp-row > input, .mcp-images, .mcp-row > button")) control.disabled = true;
      }
      delete list.dataset.edited;
    } else if (!silent) {
      // 先渲染、再报成功：顺序反了就会出现"显示已保存，但表单已经炸没了"。
      try {
        renderSettings(data.config);
        applyPluginPanels(data.config.panels);
      } catch (e) {
        await openSettings();
        $("settingsMsg").style.color = "var(--red)";
        $("settingsMsg").textContent = "已写入磁盘，但面板刷新失败：" + (e.message || e);
        return true;
      }
    }
  }
  if (data.mcpErrors?.length) {
    $("settingsMsg").textContent = "设置已保存，MCP 连接失败：" + data.mcpErrors.join("；");
    $("settingsMsg").style.color = "var(--red)";
    return false;
  }
  $("settingsMsg").style.color = "var(--green)";
  const pending = mcpOnly && appConfig.mcpServers.filter(s => !s.trusted).length;
  $("settingsMsg").textContent = silent ? "" : pending ? "已保存，" + pending + " 个服务待授权。" : "已保存，立即生效";
  return true;
}

async function testConnection() {
  const payload = collectSettings();
  $("settingsMsg").style.color = "var(--muted)";
  // 新填的 Key 需要先落盘，测试才能用到它。
  if (payload.apiKey) {
    const ok = await saveSettings(true);
    if (!ok) return;
  }
  $("settingsMsg").textContent = "测试中…";
  const res = await fetch("/api/config/test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (data.ok) {
    $("settingsMsg").style.color = "var(--green)";
    $("settingsMsg").textContent = "连接正常（" + data.ms + "ms）：" + (data.sample || "");
  } else {
    $("settingsMsg").style.color = "var(--red)";
    $("settingsMsg").textContent = "连接失败：" + (data.error || res.status);
  }
}
/* ---------------- 工作区切换 ---------------- */
let wsBrowsePath = "";
let lastWorkspace = null;

