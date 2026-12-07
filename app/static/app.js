const POLL_INTERVAL_MS = 2000;
const MAX_EVENT_LOG = 40;
const QUEUED_REASON = "已排队，暂无单个节点有足够的空闲 GPU。";

const SLOT_PALETTE = [
  { bg: "#ecfdf5", border: "#6ee7b7", fg: "#065f46" },
  { bg: "#eff6ff", border: "#93c5fd", fg: "#1e40af" },
  { bg: "#f5f3ff", border: "#c4b5fd", fg: "#5b21b6" },
  { bg: "#ecfeff", border: "#67e8f9", fg: "#155e75" },
  { bg: "#fdf2f8", border: "#f9a8d4", fg: "#9d174d" },
];

const STATUS_LABELS = {
  RUNNING: "运行中",
  QUEUED: "排队中",
  COMPLETED: "已完成",
  CANCELED: "已取消",
  CANCELING: "取消中",
  FAILED: "失败",
};

const els = {
  connectionBadge: document.querySelector("#connection-badge"),
  connectionText: document.querySelector("#connection-text"),
  lastSync: document.querySelector("#last-sync"),
  autoPoll: document.querySelector("#auto-poll"),
  refreshBtn: document.querySelector("#refresh"),
  retryRefreshBtn: document.querySelector("#retry-refresh"),

  readError: document.querySelector("#read-error"),
  readErrorTitle: document.querySelector("#read-error-title"),
  readErrorDetail: document.querySelector("#read-error-detail"),
  stalePill: document.querySelector("#stale-pill"),

  kpiClusterGpu: document.querySelector("#kpi-cluster-gpu"),
  kpiClusterMeta: document.querySelector("#kpi-cluster-meta"),
  kpiSingleNodeCard: document.querySelector("#kpi-single-node-card"),
  kpiMaxSingle: document.querySelector("#kpi-max-single"),
  kpiMaxSingleMeta: document.querySelector("#kpi-max-single-meta"),
  kpiActiveTasks: document.querySelector("#kpi-active-tasks"),
  kpiActiveMeta: document.querySelector("#kpi-active-meta"),
  kpiTerminalTasks: document.querySelector("#kpi-terminal-tasks"),
  kpiTerminalMeta: document.querySelector("#kpi-terminal-meta"),

  nodesContainer: document.querySelector("#nodes"),

  submitForm: document.querySelector("#submit-task"),
  nameInput: document.querySelector("#task-name"),
  gpuInput: document.querySelector("#task-gpu-count"),
  fieldName: document.querySelector("#field-name"),
  fieldGpu: document.querySelector("#field-gpu_count"),
  errorName: document.querySelector("#error-name"),
  errorGpu: document.querySelector("#error-gpu_count"),
  quickPills: Array.from(document.querySelectorAll(".pill-btn")),
  submitPreview: document.querySelector("#submit-preview"),
  submitBtn: document.querySelector("#submit-btn"),
  resetBtn: document.querySelector("#reset-btn"),
  feedback: document.querySelector("#feedback"),

  statusFilters: document.querySelector("#status-filters"),
  taskSearch: document.querySelector("#task-search"),
  taskSort: document.querySelector("#task-sort"),
  queueNotice: document.querySelector("#queue-notice"),
  tasksBody: document.querySelector("#tasks"),

  eventLog: document.querySelector("#event-log"),
  clearEventsBtn: document.querySelector("#clear-events"),

  detailDialog: document.querySelector("#task-detail-dialog"),
  detailTitle: document.querySelector("#detail-dialog-title"),
  detailBody: document.querySelector("#detail-body"),
  detailFeedback: document.querySelector("#detail-feedback"),
  detailPrimaryActions: document.querySelector("#detail-primary-actions"),
  detailDebugActions: document.querySelector("#detail-debug-actions"),
  closeDetailBtn: document.querySelector("#close-detail"),
  refreshDetailBtn: document.querySelector("#refresh-detail"),
};

const state = {
  overview: null,
  statusFilter: "ALL",
  searchQuery: "",
  sortOrder: "id-asc",
  latestRefresh: 0,
  pollTimer: null,
  connected: null,
  lastSyncAt: null,
  submitting: false,
  pendingSubmission: null,
  pendingTaskIds: new Set(),
  highlightedTaskIds: new Set(),
  events: [],
  activeDetailTaskId: null,
};

class ApiError extends Error {
  constructor(message, { status = 0, fieldErrors = {}, rawDetail = "" } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.fieldErrors = fieldErrors;
    this.rawDetail = rawDetail;
  }
}

function inCluster() {
  return state.overview?.backend === "kubernetes";
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function formatClock(date = new Date()) {
  return date.toLocaleTimeString("zh-CN", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatTimestamp(isoString) {
  if (!isoString) return "—";
  const parsed = new Date(isoString);
  if (Number.isNaN(parsed.getTime())) return isoString;
  return parsed.toLocaleTimeString("zh-CN", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatFullDateTime(isoString) {
  if (!isoString) return "—";
  const parsed = new Date(isoString);
  if (Number.isNaN(parsed.getTime())) return isoString;
  return `${parsed.toLocaleString("zh-CN", { hour12: false })} (${isoString})`;
}

function describeValidationError(error, submittedRawGpu) {
  const loc = Array.isArray(error.loc) ? error.loc : [];
  const field = loc.at(-1);
  if (field === "gpu_count") {
    const trimmed = String(submittedRawGpu ?? "").trim();
    if (/^\d+$/.test(trimmed) && Number.parseInt(trimmed, 10) > 4) {
      return `GPU 数量必须是 1–4 之间的整数（本次申请 ${trimmed} 卡）。`;
    }
    return "GPU 数量必须是 1–4 之间的整数（不接受空值、0、负数、小数或非整数）。";
  }
  if (field === "name") {
    return "任务名称不能为空（去除首尾空白后至少需包含 1 个字符）。";
  }
  return error.msg || "参数校验失败。";
}

async function apiRequest(path, options = {}, context = {}) {
  let response;
  try {
    response = await fetch(path, options);
  } catch {
    const isCreate = context.isCreate === true;
    const msg = isCreate
      ? "提交结果待确认。恢复连接后，可在当前页面用原参数重试。"
      : "无法连接后端服务，请检查服务是否已启动，恢复后将自动同步。";
    throw new ApiError(msg, { status: 0 });
  }

  const contentType = response.headers.get("content-type") || "";
  const body = contentType.includes("application/json")
    ? await response.json().catch(() => ({}))
    : {};

  if (response.ok) {
    if (context.isCreate && !Number.isInteger(body?.id)) {
      throw new ApiError("未收到完整的任务记录，可在当前页面用原参数重试。");
    }
    return { status: response.status, data: body };
  }

  const fieldErrors = {};
  let detailMessage = "";

  if (Array.isArray(body.detail)) {
    const messages = [];
    for (const item of body.detail) {
      const loc = Array.isArray(item.loc) ? item.loc : [];
      const field = loc.at(-1);
      const message = describeValidationError(item, context.rawGpu);
      if (field === "name" || field === "gpu_count") {
        fieldErrors[field] = message;
      }
      if (!messages.includes(message)) {
        messages.push(message);
      }
    }
    detailMessage = messages.join(" ");
  } else if (typeof body.detail === "string" && body.detail.trim()) {
    detailMessage = body.detail.trim();
  } else {
    detailMessage = response.statusText || "请求失败";
  }

  const statusTag =
    response.status === 422
      ? "参数校验失败"
      : response.status === 409
      ? "状态冲突"
      : response.status === 404
      ? "未找到资源"
      : response.status === 503
      ? "服务繁忙（可重试）"
      : "请求失败";

  throw new ApiError(`HTTP ${response.status} · ${statusTag} · ${detailMessage}`, {
    status: response.status,
    fieldErrors,
    rawDetail: detailMessage,
  });
}

/* -------------------- Event Log -------------------- */
function pushEvent(kind, badge, message) {
  state.events.unshift({
    time: formatClock(),
    kind,
    badge,
    message,
  });
  if (state.events.length > MAX_EVENT_LOG) {
    state.events.length = MAX_EVENT_LOG;
  }
  renderEventLog();
}

function renderEventLog() {
  if (!state.events.length) {
    els.eventLog.replaceChildren(el("li", "event-empty", "暂无观测记录"));
    return;
  }
  const items = state.events.map((entry) => {
    const li = el("li", "event-item");
    li.append(
      el("span", "event-time", entry.time),
      el("span", `event-badge kind-${entry.kind}`, entry.badge),
      el("span", "event-message", entry.message)
    );
    return li;
  });
  els.eventLog.replaceChildren(...items);
}

/* -------------------- Connection & Alert UI -------------------- */
function updateConnectionBadge() {
  const badge = els.connectionBadge;
  badge.classList.remove("is-online", "is-offline", "is-paused", "is-connecting");

  if (state.connected === false) {
    badge.classList.add("is-offline");
    els.connectionText.textContent = "服务连接异常";
  } else if (state.connected === true) {
    if (els.autoPoll.checked) {
      badge.classList.add("is-online");
      els.connectionText.textContent = "已连接 · 实时同步";
    } else {
      badge.classList.add("is-paused");
      els.connectionText.textContent = "已连接 · 轮询已暂停";
    }
  } else {
    badge.classList.add("is-connecting");
    els.connectionText.textContent = "正在连接服务…";
  }

  els.lastSync.textContent = state.lastSyncAt ? `同步于 ${formatClock(state.lastSyncAt)}` : "";
  els.stalePill.hidden = !(state.connected === false && state.overview !== null);
}

function showReadError(title, detail) {
  els.readErrorTitle.textContent = title;
  els.readErrorDetail.textContent = detail;
  els.readError.hidden = false;
}

function clearReadError() {
  els.readError.hidden = true;
}

/* -------------------- Form Feedback & Validation -------------------- */
function clearFieldErrors() {
  els.fieldName.classList.remove("has-error");
  els.fieldGpu.classList.remove("has-error");
  els.errorName.hidden = true;
  els.errorName.textContent = "";
  els.errorGpu.hidden = true;
  els.errorGpu.textContent = "";
}

function applyFieldErrors(fieldErrors) {
  clearFieldErrors();
  if (fieldErrors.name) {
    els.fieldName.classList.add("has-error");
    els.errorName.textContent = fieldErrors.name;
    els.errorName.hidden = false;
  }
  if (fieldErrors.gpu_count) {
    els.fieldGpu.classList.add("has-error");
    els.errorGpu.textContent = fieldErrors.gpu_count;
    els.errorGpu.hidden = false;
  }
}

function showFeedback(variant, title, detail = "") {
  const box = els.feedback;
  box.className = `feedback-banner is-${variant}`;
  const nodes = [el("span", "feedback-title", title)];
  if (detail) {
    nodes.push(el("p", "feedback-detail", detail));
  }
  box.replaceChildren(...nodes);
  box.hidden = false;
}

function clearFeedback() {
  els.feedback.hidden = true;
  els.feedback.replaceChildren();
}

function parseGpuInputForPayload(rawText) {
  const trimmed = rawText.trim();
  if (trimmed === "") {
    return { present: false, value: undefined };
  }
  if (/^[+-]?\d+$/.test(trimmed)) {
    return { present: true, value: Number.parseInt(trimmed, 10) };
  }
  if (/^[+-]?\d*\.\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    // Keep "1.0" as string so strict integer validation on backend still rejects it with HTTP 422.
    if (Number.isFinite(parsed) && !Number.isInteger(parsed)) {
      return { present: true, value: parsed };
    }
    return { present: true, value: trimmed };
  }
  return { present: true, value: trimmed };
}

function syncQuickPills() {
  const trimmed = els.gpuInput.value.trim();
  for (const btn of els.quickPills) {
    btn.classList.toggle("is-active", btn.dataset.gpu === trimmed);
  }
}

function bestFitPreviewNode(nodes, gpuCount) {
  let best = null;
  for (const node of nodes) {
    if (node.free < gpuCount) continue;
    const leftover = node.free - gpuCount;
    if (
      best === null ||
      leftover < best.leftover ||
      (leftover === best.leftover && node.node_id < best.node.node_id)
    ) {
      best = { node, leftover };
    }
  }
  return best;
}

function renderSubmitPreview() {
  const box = els.submitPreview;
  const raw = els.gpuInput.value.trim();
  box.className = "preview-box";

  if (!/^[+-]?\d+$/.test(raw)) {
    box.classList.add("is-invalid");
    box.textContent =
      raw === ""
        ? "未填写 GPU 数量：直接提交将由后端返回 HTTP 422（参数缺失），不会创建任务。"
        : `输入「${raw}」不是合法整数：GPU 数量需为 1–4 整数；直接提交可验证后端 HTTP 422 校验拦截。`;
    return;
  }

  const count = Number.parseInt(raw, 10);
  if (count < 1 || count > 4) {
    box.classList.add("is-invalid");
    box.textContent =
      count > 4
        ? `单个任务最多申请 4 卡，本次申请 ${count} 卡。`
        : `申请 ${count} 卡不合法（须为 1–4 整数）：提交后后端将返回 HTTP 422 并拒绝创建。`;
    return;
  }

  if (!state.overview) {
    box.textContent = `合法申请（${count} 卡），等待集群快照以预估调度去向…`;
    return;
  }

  const nodes = state.overview.nodes;
  if (inCluster()) {
    box.textContent = `Job 将在一个 Pod 中申请 ${count} 张 GPU，节点由 Kubernetes 调度器选择。`;
    return;
  }
  const totalFree = nodes.reduce((sum, n) => sum + n.free, 0);
  const maxSingleFree = nodes.reduce((max, n) => Math.max(max, n.free), 0);
  const fit = bestFitPreviewNode(nodes, count);

  if (fit) {
    box.classList.add("is-ready");
    box.textContent = `资源充足 · 预计按 Best Fit 立即分配至 ${fit.node.node_id} 运行（分配后该节点剩余 ${fit.leftover} 卡）。`;
  } else if (totalFree >= count) {
    box.classList.add("is-queued");
    box.textContent = `单节点资源不足（碎片化）· 集群共空闲 ${totalFree} 卡，但最大单节点仅剩 ${maxSingleFree} 卡，无法单节点承接 ${count} 卡；提交后将创建并进入 QUEUED 排队。`;
  } else {
    box.classList.add("is-queued");
    box.textContent = `资源不足将排队 · 当前最大单节点空闲 ${maxSingleFree} 卡（集群总空闲 ${totalFree} 卡）；提交后将创建并进入 QUEUED，待资源释放自动补位。`;
  }
}

/* -------------------- Cluster KPI & Node Rendering -------------------- */
function renderKpis(overview) {
  const { nodes, tasks } = overview;
  const totalCap = nodes.reduce((s, n) => s + n.capacity, 0);
  const totalUsed = nodes.reduce((s, n) => s + n.used, 0);
  const totalFree = nodes.reduce((s, n) => s + n.free, 0);
  const maxSingleFree = nodes.reduce((m, n) => Math.max(m, n.free), 0);
  const utilPct = totalCap > 0 ? Math.round((totalUsed / totalCap) * 100) : 0;

  els.kpiClusterGpu.textContent = `${totalUsed} / ${totalCap} 卡`;
  els.kpiClusterMeta.textContent = `集群总空闲 ${totalFree} 卡 · 分配率 ${utilPct}%`;

  els.kpiMaxSingle.textContent = `${maxSingleFree} 卡`;
  const isFragmented = totalFree > 0 && maxSingleFree < totalFree;
  els.kpiSingleNodeCard.classList.toggle("is-fragmented", isFragmented);

  if (inCluster()) {
    els.kpiMaxSingleMeta.textContent = "按已绑定 Pod 的 GPU 申请量统计，实际调度还取决于节点状态和约束";
  } else if (totalFree === 0) {
    els.kpiMaxSingleMeta.textContent = "所有节点已满载，新提交合法任务将进入排队";
  } else if (isFragmented) {
    els.kpiMaxSingleMeta.textContent = `集群共空 ${totalFree} 卡，但跨节点不可合并，单任务最多立即跑 ${maxSingleFree} 卡`;
  } else {
    els.kpiMaxSingleMeta.textContent = `单节点可直接承接 ≤ ${maxSingleFree} 卡任务`;
  }

  const running = tasks.filter((t) => t.status === "RUNNING");
  const queued = tasks.filter((t) => t.status === "QUEUED");
  const completed = tasks.filter((t) => t.status === "COMPLETED");
  const canceled = tasks.filter((t) => t.status === "CANCELED");

  els.kpiActiveTasks.textContent = `${running.length} 运行 · ${queued.length} 排队`;
  if (inCluster()) {
    const canceling = tasks.filter((t) => t.status === "CANCELING").length;
    els.kpiActiveMeta.textContent = `Kubernetes Job · ${canceling} 个任务正在取消`;
  } else if (queued.length > 0) {
    const head = queued[0];
    els.kpiActiveMeta.textContent = `队首任务 #${head.id}「${head.name}」需 ${head.gpu_count} 卡`;
  } else {
    els.kpiActiveMeta.textContent = "等待队列为空";
  }

  els.kpiTerminalTasks.textContent = `${completed.length} 完成 · ${canceled.length} 取消`;
  if (inCluster()) {
    els.kpiTerminalTasks.textContent += ` · ${tasks.filter((t) => t.status === "FAILED").length} 失败`;
  }
  els.kpiTerminalMeta.textContent = `共记录 ${tasks.length} 个任务`;
}

function buildNodeCard(node, runningTasksOnNode) {
  const card = el("article", "node-card");
  const pct = node.capacity > 0 ? Math.round((node.used / node.capacity) * 100) : 0;
  const isFull = node.free === 0;
  const isIdle = node.used === 0;

  if (isFull) card.classList.add("is-full");

  const top = el("div", "node-card-top");
  const nameGroup = el("div", "node-name-group");
  nameGroup.append(
    el("h3", "node-id", node.node_id),
    el("span", "node-capacity-tag", `总量 ${node.capacity} GPU`)
  );

  const statusPill = el(
    "span",
    `node-status-pill ${isFull ? "is-full" : isIdle ? "is-idle" : "is-busy"}`,
    isFull ? "已满载" : isIdle ? "完全空闲" : "运行中"
  );
  top.append(nameGroup, statusPill);

  const metrics = el("div", "node-metrics");
  const freePrimary = el("div", "node-free-primary");
  freePrimary.append(
    document.createTextNode(`空闲 ${node.free} `),
    el("span", "", `/ ${node.capacity} GPU`)
  );
  const usageSub = el("div", "node-usage-sub", `已用 ${node.used} · ${pct}%`);
  metrics.append(freePrimary, usageSub);

  const track = el("div", "progress-track");
  track.setAttribute("role", "progressbar");
  track.setAttribute("aria-label", `${node.node_id} GPU 使用率`);
  track.setAttribute("aria-valuemin", "0");
  track.setAttribute("aria-valuemax", String(node.capacity));
  track.setAttribute("aria-valuenow", String(node.used));
  const fill = el("div", `progress-fill${isFull ? " is-full" : ""}`);
  fill.style.width = `${pct}%`;
  track.append(fill);

  card.append(top, metrics, track);
  if (!inCluster()) card.append(buildSimulatedSlots(node, runningTasksOnNode));

  const runningList = el("div", "node-running-list");
  if (runningTasksOnNode.length) {
    runningList.append(el("span", "", "平台运行中任务："));
    for (const task of runningTasksOnNode) {
      const chip = el("button", "task-chip");
      chip.type = "button";
      chip.append(
        el("code", "", `#${task.id}`),
        document.createTextNode(`${task.name} (${task.gpu_count}卡)`)
      );
      chip.addEventListener("click", () => openTaskDetail(task.id));
      runningList.append(chip);
    }
  } else {
    runningList.textContent = "当前无平台任务运行";
  }
  card.append(runningList);
  return card;
}

function buildSimulatedSlots(node, runningTasksOnNode) {
  const slotsGrid = el("div", "gpu-slots");
  const slotAssignments = [];
  for (const task of runningTasksOnNode) {
    for (let i = 0; i < task.gpu_count; i += 1) {
      slotAssignments.push(task);
    }
  }

  for (let idx = 0; idx < node.capacity; idx += 1) {
    const task = slotAssignments[idx] || null;
    if (task) {
      const palette = SLOT_PALETTE[task.id % SLOT_PALETTE.length];
      const slot = el("button", "gpu-slot is-occupied");
      slot.type = "button";
      slot.style.setProperty("--slot-bg", palette.bg);
      slot.style.setProperty("--slot-border", palette.border);
      slot.style.setProperty("--slot-fg", palette.fg);
      slot.title = `点击查看任务 #${task.id}「${task.name}」详情`;
      slot.addEventListener("click", () => openTaskDetail(task.id));
      slot.append(
        el("span", "gpu-slot-index", `GPU ${idx}`),
        el("span", "gpu-slot-label", `#${task.id} ${task.name}`)
      );
      slotsGrid.append(slot);
    } else {
      const slot = el("div", "gpu-slot is-free");
      slot.append(
        el("span", "gpu-slot-index", `GPU ${idx}`),
        el("span", "gpu-slot-label", "空闲可用")
      );
      slotsGrid.append(slot);
    }
  }

  return slotsGrid;
}

function renderNodes(overview) {
  const { nodes, tasks } = overview;
  const cards = nodes.map((node) => {
    const running = tasks.filter(
      (task) => task.status === "RUNNING" && task.node_id === node.node_id
    );
    return buildNodeCard(node, running);
  });
  els.nodesContainer.replaceChildren(...cards);
  if (inCluster() && cards.length === 0) {
    els.nodesContainer.append(el("p", "panel-caption", "集群节点尚未上报可分配的 NVIDIA GPU。"));
  }
}

/* -------------------- Task Table Rendering -------------------- */
function updateFilterCounts(tasks) {
  const counts = {
    ALL: tasks.length,
    RUNNING: 0,
    QUEUED: 0,
    COMPLETED: 0,
    CANCELED: 0,
    FAILED: 0,
    CANCELING: 0,
  };
  for (const task of tasks) {
    if (counts[task.status] !== undefined) {
      counts[task.status] += 1;
    }
  }
  for (const badge of els.statusFilters.querySelectorAll("[data-count]")) {
    badge.textContent = String(counts[badge.dataset.count] ?? 0);
  }
}

function buildTaskRow(task, queueRankMap, totalFree, maxSingleFree) {
  const row = el("tr");
  if (state.highlightedTaskIds.has(task.id)) {
    row.classList.add("is-highlighted");
  }

  // ID
  row.append(el("td", "cell-id", `#${task.id}`));

  // Name
  row.append(el("td", "cell-name", task.name));

  // GPU count with visual pips
  const gpuCell = el("td");
  const gpuBadge = el("span", "gpu-badge");
  const pips = el("span", "gpu-pips");
  pips.setAttribute("aria-hidden", "true");
  for (let i = 0; i < task.gpu_count; i += 1) {
    pips.append(el("span", "gpu-pip"));
  }
  gpuBadge.append(el("span", "", `${task.gpu_count} 卡`), pips);
  gpuCell.append(gpuBadge);
  row.append(gpuCell);

  // Status + Queued Explanation
  const statusCell = el("td");
  const statusText = `${task.status} · ${STATUS_LABELS[task.status] || task.status}`;
  statusCell.append(el("span", `status-pill status-${task.status}`, statusText));

  if (task.job_name && task.message) {
    statusCell.append(el("span", "status-reason", task.message));
  } else if (!task.job_name && task.status === "QUEUED") {
    const reason = el("span", "status-reason");
    const rank = queueRankMap.get(task.id);
    if (rank !== undefined) {
      reason.append(el("span", "queue-rank-tag", `队列第 ${rank} 位`));
    }
    const extraFragmentNote =
      totalFree >= task.gpu_count
        ? `（当前集群总空闲 ${totalFree} 卡，但最大单节点仅空 ${maxSingleFree} 卡）`
        : "";
    reason.append(document.createTextNode(`${QUEUED_REASON}${extraFragmentNote}`));
    statusCell.append(reason);
  }
  row.append(statusCell);

  // Current Node
  const nodeCell = el("td");
  if (task.node_id) {
    nodeCell.append(el("span", "node-pill", task.node_id));
  } else {
    nodeCell.append(el("span", "node-empty", "—"));
  }
  row.append(nodeCell);

  // Timestamps
  const timeCell = el("td", "time-cell");
  const createdLine = el("span", "", `创建 ${formatTimestamp(task.created_at)}`);
  createdLine.title = `创建时间：${formatFullDateTime(task.created_at)}`;
  timeCell.append(createdLine);

  if (task.started_at) {
    const startedLine = el("span", "", `启动 ${formatTimestamp(task.started_at)}`);
    startedLine.title = `开始运行：${formatFullDateTime(task.started_at)}`;
    timeCell.append(startedLine);
  }
  if (task.finished_at) {
    const label = STATUS_LABELS[task.status] || "结束";
    const finishedLine = el("span", "", `${label} ${formatTimestamp(task.finished_at)}`);
    finishedLine.title = `结束时间：${formatFullDateTime(task.finished_at)}`;
    timeCell.append(finishedLine);
  }
  row.append(timeCell);

  // Actions
  const actionsCell = el("td", "actions-cell");
  const group = el("div", "actions-group");
  const isPending = state.pendingTaskIds.has(task.id);

  if (!task.job_name && task.status === "RUNNING") {
    const completeBtn = el("button", "btn btn-sm btn-complete", "完成");
    completeBtn.type = "button";
    completeBtn.disabled = isPending;
    completeBtn.addEventListener("click", () => performTaskAction(task, "complete"));
    group.append(completeBtn);
  }

  if (task.status === "RUNNING" || task.status === "QUEUED") {
    const cancelBtn = el("button", "btn btn-sm btn-danger-outline", "取消");
    cancelBtn.type = "button";
    cancelBtn.disabled = isPending;
    cancelBtn.addEventListener("click", () => performTaskAction(task, "cancel"));
    group.append(cancelBtn);
  }

  const detailBtn = el("button", "btn btn-sm btn-ghost", "详情");
  detailBtn.type = "button";
  detailBtn.addEventListener("click", () => openTaskDetail(task.id));
  group.append(detailBtn);

  actionsCell.append(group);
  row.append(actionsCell);
  return row;
}

function renderTasks(overview) {
  const { tasks, nodes } = overview;
  updateFilterCounts(tasks);

  const totalFree = nodes.reduce((s, n) => s + n.free, 0);
  const maxSingleFree = nodes.reduce((m, n) => Math.max(m, n.free), 0);

  // Persistent queue rank based on ascending ID
  const queuedOrdered = tasks.filter((t) => t.status === "QUEUED").sort((a, b) => a.id - b.id);
  const queueRankMap = new Map();
  queuedOrdered.forEach((t, idx) => queueRankMap.set(t.id, idx + 1));

  if (queuedOrdered.length > 0) {
    els.queueNotice.hidden = false;
    els.queueNotice.textContent = inCluster()
      ? `${queuedOrdered.length} 个 Job 正在等待调度、容器启动或执行结果。详情显示最新的集群状态。`
      : `当前有 ${queuedOrdered.length} 个任务处于排队状态：${QUEUED_REASON} ` +
        `集群总空闲 ${totalFree} 卡，最大单节点空闲 ${maxSingleFree} 卡；任一运行中任务释放资源后，系统将按入队 ID 顺序自动扫描并补位。`;
  } else {
    els.queueNotice.hidden = true;
  }

  const query = state.searchQuery.trim().toLowerCase();
  let visible = tasks.filter((task) => {
    if (state.statusFilter !== "ALL" && task.status !== state.statusFilter) {
      return false;
    }
    if (!query) return true;
    return (
      String(task.id).includes(query) ||
      `#${task.id}`.includes(query) ||
      task.name.toLowerCase().includes(query) ||
      (task.node_id && task.node_id.toLowerCase().includes(query)) ||
      task.status.toLowerCase().includes(query)
    );
  });

  visible = visible.slice().sort((a, b) => {
    const order = a.created_at.localeCompare(b.created_at) || a.id - b.id;
    return state.sortOrder === "id-desc" ? -order : order;
  });

  if (!visible.length) {
    const emptyRow = el("tr", "empty-row");
    const cell = el(
      "td",
      "",
      tasks.length === 0
        ? "暂无任务记录，可在上方提交首个 GPU 任务。"
        : "当前筛选条件下没有匹配的任务。"
    );
    cell.colSpan = 7;
    emptyRow.append(cell);
    els.tasksBody.replaceChildren(emptyRow);
    return;
  }

  const rows = visible.map((task) =>
    buildTaskRow(task, queueRankMap, totalFree, maxSingleFree)
  );
  els.tasksBody.replaceChildren(...rows);
}

function renderOverview(overview) {
  document.querySelector("#scheduler-caption").textContent = inCluster()
    ? "Kubernetes 根据 Pod 的申请量分配 GPU。已用量包含所有命名空间。"
    : "Best Fit 优先选择分配后剩余 GPU 最少的节点。";
  for (const status of ["FAILED", "CANCELING"]) {
    els.statusFilters.querySelector(`[data-status="${status}"]`).hidden = !inCluster();
  }
  renderKpis(overview);
  renderNodes(overview);
  renderTasks(overview);
  renderSubmitPreview();
}

/* -------------------- Snapshot Diff & Highlighting -------------------- */
function markHighlighted(taskIds) {
  if (!taskIds.length) return;
  for (const id of taskIds) {
    state.highlightedTaskIds.add(id);
  }
  window.setTimeout(() => {
    for (const id of taskIds) {
      state.highlightedTaskIds.delete(id);
    }
  }, 2400);
}

function diffSnapshots(prevOverview, nextOverview, { logExternal = false } = {}) {
  const promoted = [];
  const added = [];
  const changed = [];

  if (!prevOverview) {
    return { promoted, added, changed };
  }

  const prevMap = new Map(prevOverview.tasks.map((t) => [t.id, t]));
  for (const nextTask of nextOverview.tasks) {
    const prevTask = prevMap.get(nextTask.id);
    if (!prevTask) {
      added.push(nextTask);
      if (logExternal) {
        pushEvent(
          nextTask.status === "QUEUED" ? "warning" : "info",
          "外部新增",
          `观测到新任务 #${nextTask.id}「${nextTask.name}」（${nextTask.gpu_count} 卡，${nextTask.status}${
            nextTask.node_id ? ` @ ${nextTask.node_id}` : ""
          }）`
        );
      }
      continue;
    }

    if (prevTask.status === "QUEUED" && nextTask.status === "RUNNING") {
      promoted.push(nextTask);
      if (logExternal) {
        pushEvent(
          "success",
          "自动补位",
          `任务 #${nextTask.id}「${nextTask.name}」已从队列自动调度至 ${nextTask.node_id} 运行（${nextTask.gpu_count} 卡）`
        );
      }
    } else if (prevTask.status !== nextTask.status) {
      changed.push(nextTask);
      if (logExternal) {
        pushEvent(
          "info",
          "状态变更",
          `任务 #${nextTask.id}「${nextTask.name}」状态由 ${prevTask.status} 变为 ${nextTask.status}`
        );
      }
    }
  }

  return { promoted, added, changed };
}

/* -------------------- Data Sync & Polling -------------------- */
function scheduleNextPoll() {
  if (state.pollTimer !== null) {
    window.clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  if (!els.autoPoll.checked || document.hidden) return;
  state.pollTimer = window.setTimeout(() => {
    refreshOverview({ source: "poll" });
  }, POLL_INTERVAL_MS);
}

async function refreshOverview({ source = "manual" } = {}) {
  const revision = ++state.latestRefresh;
  if (source === "manual") {
    els.refreshBtn.disabled = true;
  }

  try {
    const { data: nextOverview } = await apiRequest("/api/overview");
    if (revision !== state.latestRefresh) return null;

    const wasOffline = state.connected === false;
    const isInitial = state.overview === null;
    const prevOverview = state.overview;

    state.overview = nextOverview;
    state.connected = true;
    state.lastSyncAt = new Date();
    clearReadError();
    updateConnectionBadge();

    const diff = diffSnapshots(prevOverview, nextOverview, {
      logExternal: source === "poll",
    });
    markHighlighted([
      ...diff.promoted.map((t) => t.id),
      ...diff.added.map((t) => t.id),
    ]);

    renderOverview(nextOverview);

    if (isInitial) {
      const runningCount = nextOverview.tasks.filter((t) => t.status === "RUNNING").length;
      const queuedCount = nextOverview.tasks.filter((t) => t.status === "QUEUED").length;
      pushEvent(
        "info",
        "已同步",
        `已连接后端服务：共 ${nextOverview.tasks.length} 条任务（${runningCount} 运行 / ${queuedCount} 排队）`
      );
    } else if (wasOffline) {
      pushEvent(
        "success",
        "连接恢复",
        `后端服务连接已恢复，已重新加载 ${nextOverview.tasks.length} 条持久化任务记录`
      );
    }

    if (els.detailDialog.open && state.activeDetailTaskId !== null) {
      const updated = nextOverview.tasks.find((t) => t.id === state.activeDetailTaskId);
      if (updated) {
        renderTaskDetailContent(updated);
      }
    }

    return { overview: nextOverview, diff };
  } catch (error) {
    if (revision !== state.latestRefresh) return null;
    const wasOnline = state.connected !== false;
    state.connected = false;
    updateConnectionBadge();

    showReadError(
      error.status === 0 ? "后端服务不可达" : `集群总览获取失败 (HTTP ${error.status})`,
      error.message
    );

    if (wasOnline) {
      pushEvent("error", "连接异常", `读取 /api/overview 失败：${error.message}`);
    }
    return null;
  } finally {
    if (source === "manual") {
      els.refreshBtn.disabled = false;
    }
    scheduleNextPoll();
  }
}

/* -------------------- Mutations: Submit / Complete / Cancel -------------------- */
async function handleSubmit(event) {
  event.preventDefault();
  if (state.submitting) return;

  clearFieldErrors();
  clearFeedback();

  const rawName = els.nameInput.value;
  const rawGpu = els.gpuInput.value;
  const parsedGpu = parseGpuInputForPayload(rawGpu);

  const payload = { name: rawName };
  if (parsedGpu.present) {
    payload.gpu_count = parsedGpu.value;
  }

  state.submitting = true;
  els.submitBtn.disabled = true;
  els.submitBtn.textContent = "提交中…";

  try {
    const body = JSON.stringify(payload);
    if (state.pendingSubmission?.body !== body) {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      const key = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
      state.pendingSubmission = { body, key };
    }
    const { status, data: task } = await apiRequest(
      "/api/tasks",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": state.pendingSubmission.key },
        body,
      },
      { rawGpu, isCreate: true }
    );

    state.pendingSubmission = null;
    markHighlighted([task.id]);

    if (task.status === "RUNNING") {
      showFeedback(
        "success",
        `HTTP ${status} · 任务 #${task.id}「${task.name}」已立即分配运行`,
        `分配节点：${task.node_id}，占用 ${task.gpu_count} 张 GPU。`
      );
      pushEvent(
        "success",
        "已分配",
        `提交任务 #${task.id}「${task.name}」（${task.gpu_count} 卡）→ 分配至 ${task.node_id} 运行`
      );
    } else if (task.status === "QUEUED") {
      showFeedback(
        "warning",
        `HTTP ${status} · 任务 #${task.id}「${task.name}」已受理并排队（QUEUED）`,
        task.message || QUEUED_REASON
      );
      pushEvent(
        "warning",
        "已排队",
        `提交任务 #${task.id}「${task.name}」（${task.gpu_count} 卡）→ QUEUED`
      );
    } else {
      showFeedback("success", `任务 #${task.id} 已受理，当前状态为 ${task.status}。`);
    }

    els.nameInput.value = "";
    els.gpuInput.value = "1";
    syncQuickPills();
    await refreshOverview({ source: "mutation" });
  } catch (error) {
    if (error instanceof ApiError && Object.keys(error.fieldErrors).length > 0) {
      applyFieldErrors(error.fieldErrors);
    }
    const detail =
      error.status === 422
        ? "任务列表与节点资源未发生变更，请修正红色高亮字段后重试。"
        : "";
    showFeedback("error", error.message, detail);
    pushEvent("error", error.status === 422 ? "输入异常" : "提交失败", error.message);
    await refreshOverview({ source: "mutation" });
  } finally {
    state.submitting = false;
    els.submitBtn.disabled = false;
    els.submitBtn.textContent = "提交任务";
    renderSubmitPreview();
  }
}

async function performTaskAction(task, action, { fromDialog = false } = {}) {
  const actionLabel = action === "complete" ? "完成" : "取消";
  state.pendingTaskIds.add(task.id);
  if (state.overview) {
    renderTasks(state.overview);
  }

  try {
    const { status, data: updated } = await apiRequest(
      `/api/tasks/${task.id}/${action}`,
      { method: "POST" }
    );

    const synced = await refreshOverview({ source: "mutation" });
    const promoted = synced?.diff?.promoted || [];

    const backfillSummary = promoted.length
      ? `自动补位：${promoted
          .map((t) => `#${t.id}「${t.name}」→ ${t.node_id}(${t.gpu_count}卡)`)
          .join("，")}`
      : "";

    const isIdempotent = task.status === updated.status;
    const title = updated.job_name
      ? `任务 #${updated.id} · ${STATUS_LABELS[updated.status]}`
      : isIdempotent
      ? `HTTP ${status} · 任务 #${updated.id} 已处于 ${updated.status}（幂等返回原记录）`
      : `HTTP ${status} · 任务 #${updated.id}「${updated.name}」已${actionLabel}（${updated.status}）`;

    const detail = updated.job_name
      ? (updated.message || "")
      : backfillSummary
      ? `${backfillSummary}。节点余量已实时更新。`
      : isIdempotent
      ? "原终态与时间戳保持不变，未重复释放其他任务的 GPU。"
      : task.status === "RUNNING"
      ? "已释放占用的 GPU 并尝试重调度等待队列。"
      : "已退出等待队列，未影响运行中节点的占用。";

    showFeedback("success", title, detail);
    pushEvent(
      "success",
      isIdempotent ? "幂等重试" : actionLabel,
      backfillSummary
        ? `任务 #${updated.id}「${updated.name}」→ ${updated.status}；${backfillSummary}`
        : `任务 #${updated.id}「${updated.name}」→ ${updated.status}`
    );

    if (fromDialog) {
      showDetailFeedback("success", `${title}${detail ? ` · ${detail}` : ""}`);
      renderTaskDetailContent(updated);
    }
  } catch (error) {
    showFeedback("error", `对任务 #${task.id} 执行${actionLabel}失败 · ${error.message}`);
    pushEvent(
      "error",
      error.status === 409 ? "状态冲突" : error.status === 404 ? "未找到" : "操作失败",
      `对任务 #${task.id} 执行${actionLabel}失败：${error.message}`
    );
    if (fromDialog) {
      showDetailFeedback("error", error.message);
    }
    await refreshOverview({ source: "mutation" });
  } finally {
    state.pendingTaskIds.delete(task.id);
    if (state.overview) {
      renderTasks(state.overview);
    }
  }
}

/* -------------------- Task Detail Dialog (GET /api/tasks/{id}) -------------------- */
function showDetailFeedback(variant, message) {
  els.detailFeedback.className = `detail-feedback is-${variant}`;
  els.detailFeedback.textContent = message;
  els.detailFeedback.hidden = false;
}

function clearDetailFeedback() {
  els.detailFeedback.hidden = true;
  els.detailFeedback.textContent = "";
}

function renderTaskDetailContent(task) {
  els.detailTitle.textContent = `任务 #${task.id} · ${task.name}`;

  const dl = el("dl", "detail-dl");
  const fields = [
    ["任务 ID", `#${task.id}`],
    ["任务名称", task.name],
    ["申请 GPU", `${task.gpu_count} 张整卡`],
    ["当前状态", `${task.status} (${STATUS_LABELS[task.status] || task.status})`],
    ["分配节点", task.node_id ?? "—"],
    ["创建时间", formatFullDateTime(task.created_at)],
    ["启动时间", formatFullDateTime(task.started_at)],
    ["结束时间", formatFullDateTime(task.finished_at)],
  ];
  if (task.job_name) fields.push(["Job", task.job_name]);
  if (task.message) fields.push(["集群状态", task.message]);

  for (const [label, value] of fields) {
    dl.append(el("dt", "", label), el("dd", "", value));
  }
  els.detailBody.replaceChildren(dl);

  // Primary valid actions
  const primaryNodes = [];
  if (!task.job_name && task.status === "RUNNING") {
    const btn = el("button", "btn btn-sm btn-complete", "完成任务");
    btn.type = "button";
    btn.addEventListener("click", () => performTaskAction(task, "complete", { fromDialog: true }));
    primaryNodes.push(btn);
  }
  if (task.status === "RUNNING" || task.status === "QUEUED") {
    const btn = el("button", "btn btn-sm btn-danger-outline", "取消任务");
    btn.type = "button";
    btn.addEventListener("click", () => performTaskAction(task, "cancel", { fromDialog: true }));
    primaryNodes.push(btn);
  }
  els.detailPrimaryActions.replaceChildren(...primaryNodes);
  document.querySelector(".debug-api-panel").hidden = Boolean(task.job_name);

  // Debug API verification actions (allows testing 200 idempotent retry and 409 conflict directly)
  const debugComplete = el("button", "btn btn-sm btn-secondary", "POST /complete");
  debugComplete.type = "button";
  debugComplete.addEventListener("click", () =>
    performTaskAction(task, "complete", { fromDialog: true })
  );

  const debugCancel = el("button", "btn btn-sm btn-secondary", "POST /cancel");
  debugCancel.type = "button";
  debugCancel.addEventListener("click", () =>
    performTaskAction(task, "cancel", { fromDialog: true })
  );
  els.detailDebugActions.replaceChildren(debugComplete, debugCancel);
}

async function openTaskDetail(taskId) {
  state.activeDetailTaskId = taskId;
  clearDetailFeedback();
  els.detailTitle.textContent = `任务 #${taskId}`;
  els.detailBody.replaceChildren(el("p", "panel-caption", "正在从 /api/tasks/{id} 获取最新状态…"));
  els.detailPrimaryActions.replaceChildren();
  els.detailDebugActions.replaceChildren();

  if (!els.detailDialog.open && typeof els.detailDialog.showModal === "function") {
    els.detailDialog.showModal();
  }

  try {
    const { data: task } = await apiRequest(`/api/tasks/${taskId}`);
    if (state.activeDetailTaskId !== taskId) return;
    renderTaskDetailContent(task);
  } catch (error) {
    if (state.activeDetailTaskId !== taskId) return;
    els.detailBody.replaceChildren();
    showDetailFeedback("error", error.message);
    pushEvent("error", "详情查询失败", `GET /api/tasks/${taskId} 失败：${error.message}`);
  }
}

/* -------------------- Event Wiring -------------------- */
els.submitForm.addEventListener("submit", handleSubmit);

els.resetBtn.addEventListener("click", () => {
  els.nameInput.value = "";
  els.gpuInput.value = "1";
  clearFieldErrors();
  clearFeedback();
  syncQuickPills();
  renderSubmitPreview();
  els.nameInput.focus();
});

els.nameInput.addEventListener("input", () => {
  if (els.fieldName.classList.contains("has-error")) {
    els.fieldName.classList.remove("has-error");
    els.errorName.hidden = true;
  }
});

els.gpuInput.addEventListener("input", () => {
  if (els.fieldGpu.classList.contains("has-error")) {
    els.fieldGpu.classList.remove("has-error");
    els.errorGpu.hidden = true;
  }
  syncQuickPills();
  renderSubmitPreview();
});

for (const pill of els.quickPills) {
  pill.addEventListener("click", () => {
    els.gpuInput.value = pill.dataset.gpu;
    if (els.fieldGpu.classList.contains("has-error")) {
      els.fieldGpu.classList.remove("has-error");
      els.errorGpu.hidden = true;
    }
    syncQuickPills();
    renderSubmitPreview();
  });
}

els.statusFilters.addEventListener("click", (event) => {
  const tab = event.target.closest(".filter-tab");
  if (!tab) return;
  state.statusFilter = tab.dataset.status;
  for (const btn of els.statusFilters.querySelectorAll(".filter-tab")) {
    const active = btn === tab;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", String(active));
  }
  if (state.overview) {
    renderTasks(state.overview);
  }
});

els.taskSearch.addEventListener("input", () => {
  state.searchQuery = els.taskSearch.value;
  if (state.overview) {
    renderTasks(state.overview);
  }
});

els.taskSort.addEventListener("change", () => {
  state.sortOrder = els.taskSort.value;
  if (state.overview) {
    renderTasks(state.overview);
  }
});

els.refreshBtn.addEventListener("click", () => refreshOverview({ source: "manual" }));
els.retryRefreshBtn.addEventListener("click", () => refreshOverview({ source: "manual" }));

els.autoPoll.addEventListener("change", () => {
  updateConnectionBadge();
  if (els.autoPoll.checked) {
    refreshOverview({ source: "manual" });
  } else if (state.pollTimer !== null) {
    window.clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && els.autoPoll.checked) {
    refreshOverview({ source: "poll" });
  } else if (document.hidden && state.pollTimer !== null) {
    window.clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
});

els.clearEventsBtn.addEventListener("click", () => {
  state.events = [];
  renderEventLog();
});

els.closeDetailBtn.addEventListener("click", () => {
  els.detailDialog.close();
});

els.detailDialog.addEventListener("close", () => {
  state.activeDetailTaskId = null;
});

els.detailDialog.addEventListener("click", (event) => {
  if (event.target === els.detailDialog) {
    els.detailDialog.close();
  }
});

els.refreshDetailBtn.addEventListener("click", () => {
  if (state.activeDetailTaskId !== null) {
    openTaskDetail(state.activeDetailTaskId);
  }
});

/* -------------------- Boot -------------------- */
syncQuickPills();
renderSubmitPreview();
refreshOverview({ source: "initial" });
