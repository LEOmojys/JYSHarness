/**
 * 审批弹窗与队列（从 app.js 拆出）。
 *
 * 为什么拆：这块有独立状态（队列、正在显示的那条），
 * 和会话流渲染无关；放在 app.js 里既让主文件超长，也让"审批被覆盖"这类
 * 状态问题更难看清。
 *
 * 与 settings.js 一致：经典脚本，共享全局作用域，加载顺序由 index.html 保证。
 */
let pendingPerm = null;
/**
 * 审批队列。
 *
 * 以前是"来一个就把 pendingPerm 覆盖掉"：两个会话同时跑时，前一个请求会从
 * 界面上消失，服务端一直等到超时后按拒绝处理 —— 用户根本没看到那次询问。
 * 现在排队逐个问，并在标题里标出"是哪个会话 / 是否子 Agent"。
 */
let permQueue = [];

/** Esc 处理用：有没有正在等待答复的请求。 */
function hasPendingPermission() {
  return Boolean(pendingPerm);
}

function syncPermissions(requests) {
  permQueue = requests.slice();
  presentNextPermission();
}

function showPermission(ev) {
  if (permQueue.some(q => q.id === ev.id)) return;
  permQueue.push(ev);
  if (!pendingPerm) presentNextPermission();
  // 弹窗已经在显示时，后面的请求只会改变"还有几个在排队"，这里要刷新一下提示
  else $("permTip").textContent = permissionTipText();
}

/** 显示可用授权范围及排队数量。 */
function permissionTipText() {
  const ev = permQueue[0];
  const tip = ev?.decision?.canRemember
    ? "仅记住同一目录、工具和完整参数。本次任务到本条消息处理结束，本会话到关闭或撤销为止。"
    : "这项操作只能逐次确认。";
  const waiting = permQueue.length - 1;
  return tip + (waiting > 0 ? "（还有 " + waiting + " 个请求排队）" : "");
}

/** 呈现队首请求；队列空则收起弹窗。 */
function presentNextPermission() {
  const ev = permQueue[0];
  if (!ev) {
    pendingPerm = null;
    $("permModal").classList.add("hidden");
    return;
  }
  pendingPerm = ev.id;
  // 子 Agent 发起 / 非当前会话的请求都要标出来：用户有权知道自己在替谁批准
  const from = ev.origin === "subagent" ? "（子 Agent 发起）" : "";
  // 重连时审批快照可能先于页面状态到达，始终标出发起会话。
  const session = ev.sessionId ? " · 会话 " + String(ev.sessionId).slice(-6) : "";
  const retry = ev.decision.reason === "uncertain_retry";
  $("permTitle").textContent = (retry ? "确认重试 " : "允许执行 ") + ev.toolName + "？" + from + session;
  $("permReason").textContent = retry ? ev.decision.message : permissionReasonText(ev.decision) + "（" + ev.decision.reason + "）";
  $("taskBtn").hidden = $("alwaysBtn").hidden = !ev.decision.canRemember;
  $("permInput").textContent = ev.toolName === "Memory" && ev.decision.memoryRevision
    ? ev.input.action + "\n" + ev.decision.message : JSON.stringify(ev.input, null, 2);
  $("permTip").textContent = permissionTipText();
  $("permModal").classList.remove("hidden");
  $(retry || ev.toolName === "Memory" ? "denyBtn" : "allowBtn").focus();
}

function hidePermission(id) {
  // 本地答复和服务端确认可能先后到达。只移除同一请求，保留其他会话的审批。
  permQueue = permQueue.filter(q => q.id !== id);
  if (pendingPerm === id) presentNextPermission();
  else if (pendingPerm) $("permTip").textContent = permissionTipText();
}

async function answer(decision) {
  if (!pendingPerm) return;
  const id = pendingPerm;
  try {
    const res = await fetch("/api/permission", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, decision }),
    });
    if (res.ok || res.status === 404) return hidePermission(id);
  } catch {
    // 连接失败时保留弹窗，让用户重试。
  }
  if (pendingPerm === id) notice("审批答复未送达，请重试");
}
