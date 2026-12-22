// The editable model ID remains the source for collectSettings, including
// deployments that do not expose /models or use a private alias.
function mountModelCatalog(cfg, section, provider, model, key, updateWindow) {
  const base = $("cfgBaseUrl");
  const picker = el("select");
  picker.id = "cfgModelPicker";
  const row = el("div", "form-inline catalog-row");
  const refresh = button("ghost", "刷新清单", () => void load(true));
  refresh.id = "refreshModelsBtn";
  row.appendChild(picker);
  row.appendChild(refresh);
  section.appendChild(field("可用模型", row));
  const manual = field("模型 ID", model);
  section.appendChild(manual);
  const status = el("div", "form-hint catalog-status");
  status.id = "modelCatalogStatus";
  status.setAttribute("role", "status");
  section.appendChild(status);
  const details = el("div", "model-advice");
  details.id = "modelAdvice";
  details.hidden = true;
  section.appendChild(details);

  let entries = [];
  let request;
  let generation = 0;
  let applied;
  function option(value, label) {
    const opt = el("option", "", label);
    opt.value = value;
    picker.appendChild(opt);
  }

  function renderAdvice() {
    const item = entries.find(m => m.id === model.value.trim());
    details.replaceChildren();
    details.hidden = !item;
    if (!item) return;
    const fmt = n => n ? n.toLocaleString("zh-CN") : "未提供";
    const rec = item.recommended;
    const title = el("div", "advice-title");
    title.appendChild(el("strong", "", item.name || item.id));
    const apply = button("ghost", "填入推荐值", () => {
      const fields = { cfgWindow: rec.contextWindow, cfgMaxTokens: rec.maxTokens };
      if (rec.reasoningEffort && [...$("cfgEffort").options].some(o => o.value === rec.reasoningEffort)) {
        fields.cfgEffort = rec.reasoningEffort;
      }
      applied = applied || {};
      for (const [id, value] of Object.entries(fields)) {
        const control = $(id);
        if (!applied[id]) applied[id] = { original: control.value, edited: control.dataset.edited };
        control.value = String(value);
        control.dataset.edited = "true";
        applied[id].value = control.value;
      }
      apply.textContent = "已填入，保存后生效";
    });
    apply.id = "applyModelAdvice";
    title.appendChild(apply);
    details.appendChild(title);
    const features = [];
    if (item.inputs.includes("image")) features.push("图片输入");
    if (item.efforts.length) features.push("推理档位 " + item.efforts.join(" / "));
    details.appendChild(el("div", "model-spec", "服务商规格 · 窗口 " + fmt(item.contextWindow) +
      " · 最大输出 " + fmt(item.maxOutputTokens) + (features.length ? " · " + features.join(" · ") : "")));
    details.appendChild(el("div", "", "推荐 · 窗口 " + fmt(rec.contextWindow) + (item.contextWindow ? "" : "（估算）") +
      " · 单次输出 " + fmt(rec.maxTokens) +
      (rec.reasoningEffort ? " · 推理 " + rec.reasoningEffort : "")));
  }

  // Do not silently transfer an unsaved recommendation to another model.
  function restoreDraft() {
    for (const [id, saved] of Object.entries(applied || {})) {
      const control = $(id);
      if (control.value !== saved.value) continue;
      control.value = saved.original;
      if (saved.edited) control.dataset.edited = saved.edited;
      else delete control.dataset.edited;
    }
    applied = null;
  }

  function fillPicker() {
    picker.replaceChildren();
    option("", "手动输入模型 ID");
    const items = entries.length ? entries : (MODEL_PRESETS[provider.value] || []).map(id => ({ id }));
    for (const item of items) option(item.id, item.name && item.name !== item.id ? item.name + " · " + item.id : item.id);
    picker.value = items.some(m => m.id === model.value.trim()) ? model.value.trim() : "";
    manual.hidden = !!picker.value;
    renderAdvice();
  }

  function reset() {
    generation++;
    request?.abort();
    restoreDraft();
    entries = [];
    refresh.disabled = provider.value === "mock";
    refresh.textContent = "获取模型";
    fillPicker();
    status.textContent = refresh.disabled ? "离线模式使用本地模型。" : "填写连接信息后获取清单，也可手动输入模型 ID。";
  }

  async function load(force) {
    if (provider.value === "mock") return;
    const id = ++generation;
    request?.abort();
    request = new AbortController();
    refresh.disabled = true;
    status.textContent = "正在获取模型清单…";
    try {
      const res = await fetch("/api/config/models", {
        method: "POST", headers: { "content-type": "application/json" }, signal: request.signal,
        body: JSON.stringify({ session: cfg.session, provider: provider.value, baseUrl: base.value.trim(),
          apiKey: key.value.trim() || undefined, refresh: force }),
      });
      const data = await res.json();
      if (id !== generation || !picker.isConnected) return;
      if (!res.ok || !data.models?.length) throw new Error(data.error || "服务商未提供模型清单。");
      entries = data.models;
      fillPicker();
      const missing = model.value.trim() && !picker.value;
      status.textContent = (data.cached ? "缓存" : "在线") + " · " + entries.length + " 个候选模型 · " +
        new Date(data.fetchedAt).toLocaleTimeString("zh-CN") +
        (missing ? " · 当前 ID 未列出，已保留，可从上方选择。" : " · 实际调用权限以服务商为准。");
    } catch (e) {
      if (id !== generation || !picker.isConnected) return;
      status.textContent = (e.message || "获取失败。") + (entries.length ? " 保留上次清单。" : " 可使用预设或手动输入。");
    } finally {
      if (id === generation) {
        refresh.disabled = false;
        refresh.textContent = "刷新清单";
      }
    }
  }

  picker.addEventListener("change", () => {
    restoreDraft();
    manual.hidden = !!picker.value;
    if (picker.value) {
      model.value = picker.value;
      updateWindow();
    } else {
      model.focus();
      model.select();
    }
    renderAdvice();
  });
  model.addEventListener("input", () => {
    restoreDraft();
    updateWindow();
    renderAdvice();
  });
  provider.addEventListener("change", () => {
    const defaults = cfg.defaults[provider.value] || {};
    model.value = defaults.model || "";
    base.value = defaults.baseUrl || "";
    key.value = "";
    key.placeholder = "输入新密钥，或留空使用此服务商已保存的密钥";
    reset();
    updateWindow();
    void load(false);
  });
  base.addEventListener("input", () => {
    key.value = "";
    key.placeholder = "请填写此地址对应的 API Key";
    reset();
  });
  key.addEventListener("input", reset);
  // Never send a partially typed credential, or auto-submit it to a custom URL.
  key.addEventListener("change", () => {
    if (key.value.trim() && base.value.trim() === cfg.defaults[provider.value]?.baseUrl) void load(false);
  });
  reset();
  updateWindow();
  if (cfg.key.present) void load(false);
}
