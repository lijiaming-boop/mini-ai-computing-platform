"use strict";

const M = window.SchedModel;

const DEFAULT_POLL_MS = 2000;
const POLL_OPTIONS = [1000, 2000, 5000, 10000];
const RUNTIME_OPTIONS = [60000, 120000, 300000, 600000, 1800000, 3600000];
const MAX_BACKOFF_MS = 30000;
const REQUEST_TIMEOUT_MS = 8000;
const MAX_EVENT_LOG = 60;
const MAX_HISTORY_POINTS = 240;
const TIMELINE_REFRESH_TICKS = 5;
const VIRTUAL_TASK_ID = 2n ** 63n; // Sort the submit preview after every persisted task.
const POLICY_LABELS = {
  fifo: "严格 FIFO · 等待队首获得 GPU 后再分配后续任务",
  greedy_backfill: "贪心回填 · 后续任务可以使用足够的空闲 GPU",
  fair_backfill: "公平回填 · 为最早受阻任务保留卡号，其余空闲卡可回填",
};
const BASE_TITLE = "GPU 任务调度控制台 · Mini AI Computing Platform";
const PREFS_KEY = "gpu-console:prefs:v2";
const HISTORY_KEY = "gpu-console:util-history:v1";
const LAYOUT_KEY = "gpu-console:slot-layout:v1";
const SVG_NS = "http://www.w3.org/2000/svg";

const SLOT_PALETTE = [
  { bg: "#ecfdf5", border: "#6ee7b7", fg: "#065f46" },
  { bg: "#eff6ff", border: "#93c5fd", fg: "#1e40af" },
  { bg: "#f5f3ff", border: "#c4b5fd", fg: "#5b21b6" },
  { bg: "#ecfeff", border: "#67e8f9", fg: "#155e75" },
  { bg: "#fdf2f8", border: "#f9a8d4", fg: "#9d174d" },
  { bg: "#eef2ff", border: "#a5b4fc", fg: "#3730a3" },
  { bg: "#f7fee7", border: "#bef264", fg: "#3f6212" },
];

const STATUS_LABELS = {
  RUNNING: "运行中",
  FINISHING: "等待结果",
  QUEUED: "排队中",
  COMPLETED: "已完成",
  CANCELED: "已取消",
  CANCELING: "取消中",
  FAILED: "失败",
};

const SORT_LABELS = {
  id: "ID",
  name: "名称",
  gpu: "GPU 数量",
  status: "状态",
  created: "提交时间",
  waited: "等待时长",
  runtime: "运行时长",
  eta: "预计等待",
};

const DEFAULT_SORT_DIR = {
  id: "asc",
  name: "asc",
  gpu: "desc",
  status: "asc",
  created: "desc",
  waited: "desc",
  runtime: "desc",
  eta: "asc",
};

/* -------------------- Persistence -------------------- */
function safeStorage(name) {
  try {
    const storage = window[name];
    const probe = "__probe__";
    storage.setItem(probe, probe);
    storage.removeItem(probe);
    return storage;
  } catch {
    return null;
  }
}

const localStore = safeStorage("localStorage");
const sessionStore = safeStorage("sessionStorage");

function loadJSON(storage, key, fallback) {
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function saveJSON(storage, key, value) {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    /* quota or privacy mode: ignore */
  }
}

function loadPrefs() {
  const defaults = {
    pollMs: DEFAULT_POLL_MS,
    defaultRuntimeMs: 300000,
    status: "ALL",
    node: "ALL",
    gpu: [],
    sortKey: null,
    sortDir: "asc",
    clusterView: "topology",
  };
  const saved = loadJSON(localStore, PREFS_KEY, {});
  const prefs = { ...defaults, ...saved };
  if (!POLL_OPTIONS.includes(prefs.pollMs)) prefs.pollMs = defaults.pollMs;
  if (!RUNTIME_OPTIONS.includes(prefs.defaultRuntimeMs)) prefs.defaultRuntimeMs = defaults.defaultRuntimeMs;
  if (!["ALL", ...Object.keys(STATUS_LABELS)].includes(prefs.status)) prefs.status = "ALL";
  if (typeof prefs.node !== "string") prefs.node = "ALL";
  prefs.gpu = Array.isArray(prefs.gpu) ? prefs.gpu.map(Number).filter((g) => g >= 1 && g <= 4) : [];
  if (!Object.hasOwn(SORT_LABELS, prefs.sortKey)) prefs.sortKey = null;
  if (prefs.sortDir !== "asc" && prefs.sortDir !== "desc") prefs.sortDir = "asc";
  if (prefs.clusterView !== "timeline") prefs.clusterView = "topology";
  return prefs;
}

const prefs = loadPrefs();

function savePrefs() {
  saveJSON(localStore, PREFS_KEY, prefs);
}

/* -------------------- DOM References -------------------- */
const $ = (selector) => document.querySelector(selector);

const els = {
  connectionBadge: $("#connection-badge"),
  connectionText: $("#connection-text"),
  lastSync: $("#last-sync"),
  autoPoll: $("#auto-poll"),
  pollInterval: $("#poll-interval"),
  pollProgressFill: $("#poll-progress-fill"),
  pollCountdown: $("#poll-countdown"),
  refreshBtn: $("#refresh"),
  retryRefreshBtn: $("#retry-refresh"),

  readError: $("#read-error"),
  readErrorTitle: $("#read-error-title"),
  readErrorDetail: $("#read-error-detail"),
  stalePill: $("#stale-pill"),

  kpiClusterGpu: $("#kpi-cluster-gpu"),
  kpiClusterMeta: $("#kpi-cluster-meta"),
  kpiSingleNodeCard: $("#kpi-single-node-card"),
  kpiMaxSingle: $("#kpi-max-single"),
  kpiMaxSingleMeta: $("#kpi-max-single-meta"),
  kpiQueueCard: $("#kpi-queue-card"),
  kpiActiveTasks: $("#kpi-active-tasks"),
  kpiActiveMeta: $("#kpi-active-meta"),
  kpiTerminalTasks: $("#kpi-terminal-tasks"),
  kpiTerminalMeta: $("#kpi-terminal-meta"),

  clusterViewSwitch: $("#cluster-view-switch"),
  clusterRing: $("#cluster-ring"),
  clusterLegend: $("#cluster-legend"),
  utilSparkline: $("#util-sparkline"),
  sparklineRange: $("#sparkline-range"),
  nodesContainer: $("#nodes"),
  timeline: $("#cluster-timeline"),

  defaultRuntime: $("#default-runtime"),
  estimateBasis: $("#estimate-basis"),
  queueList: $("#queue-list"),

  submitForm: $("#submit-task"),
  nameInput: $("#task-name"),
  gpuInput: $("#task-gpu-count"),
  fieldName: $("#field-name"),
  fieldGpu: $("#field-gpu_count"),
  errorName: $("#error-name"),
  errorGpu: $("#error-gpu_count"),
  quickPills: Array.from(document.querySelectorAll(".pill-btn")),
  submitPreview: $("#submit-preview"),
  submitBtn: $("#submit-btn"),
  resetBtn: $("#reset-btn"),
  feedback: $("#feedback"),

  statusFilters: $("#status-filters"),
  taskSearch: $("#task-search"),
  taskSort: $("#task-sort"),
  filterNode: $("#filter-node"),
  filterGpu: $("#filter-gpu"),
  resetFilters: $("#reset-filters"),
  taskCount: $("#task-count"),
  tasksHead: $("#tasks-head"),
  queueNotice: $("#queue-notice"),
  tasksBody: $("#tasks"),

  eventLog: $("#event-log"),
  clearEventsBtn: $("#clear-events"),

  detailDialog: $("#task-detail-dialog"),
  detailTitle: $("#detail-dialog-title"),
  detailLiveTag: $("#detail-live-tag"),
  detailBody: $("#detail-body"),
  detailFeedback: $("#detail-feedback"),
  detailPrimaryActions: $("#detail-primary-actions"),
  detailDebugActions: $("#detail-debug-actions"),
  closeDetailBtn: $("#close-detail"),
  refreshDetailBtn: $("#refresh-detail"),
  detailPrev: $("#detail-prev"),
  detailNext: $("#detail-next"),
};

/* -------------------- State -------------------- */
const state = {
  overview: null,
  signature: "",
  taskMap: new Map(),
  explanations: new Map(),
  runtime: null,
  sim: null,
  slotLayout: loadJSON(sessionStore, LAYOUT_KEY, null),
  changedSlots: new Set(),

  searchQuery: "",
  visibleTaskIds: [],
  nodeOptionsKey: "",

  latestRefresh: 0,
  pollTimer: null,
  nextPollAt: null,
  failures: 0,
  connected: null,
  lastSyncAt: null,
  clockSkewMs: 0,
  tickCount: 0,
  channel: null,

  submitting: false,
  pendingSubmissions: new Map(),
  pendingTaskIds: new Set(),
  highlightedTaskIds: new Set(),
  events: [],
  taskHistory: new Map(),
  utilHistory: loadJSON(sessionStore, HISTORY_KEY, []),
  hoverTaskId: null,

  activeDetailTaskId: null,
  detailRequest: null,
};

function inCluster() {
  return state.overview?.backend === "kubernetes";
}

/* -------------------- Helpers -------------------- */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    node.setAttribute(key, String(value));
  }
  return node;
}

function nowMs() {
  return Date.now() + state.clockSkewMs;
}

function taskIdFromText(text) {
  const id = BigInt(text);
  return id <= Number.MAX_SAFE_INTEGER ? Number(id) : String(id);
}

function paletteFor(taskId) {
  return SLOT_PALETTE[BigInt(taskId) % BigInt(SLOT_PALETTE.length)];
}

function applyPalette(node, taskId) {
  const palette = paletteFor(taskId);
  node.style.setProperty("--slot-bg", palette.bg);
  node.style.setProperty("--slot-border", palette.border);
  node.style.setProperty("--slot-fg", palette.fg);
}

const fmt = (ms) => M.formatDuration(ms);

function formatClock(date = new Date()) {
  return date.toLocaleTimeString("zh-CN", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatClockMs(ms) {
  return Number.isFinite(ms) ? formatClock(new Date(ms)) : "—";
}

function formatTimestamp(isoString) {
  if (!isoString) return "—";
  const parsed = new Date(isoString);
  if (Number.isNaN(parsed.getTime())) return isoString;
  return formatClock(parsed);
}

function formatFullDateTime(isoString) {
  if (!isoString) return "—";
  const parsed = new Date(isoString);
  if (Number.isNaN(parsed.getTime())) return isoString;
  return `${parsed.toLocaleString("zh-CN", { hour12: false })} (${isoString})`;
}

function formatSlots(slots) {
  if (!slots || !slots.length) return "";
  const sorted = slots.slice().sort((a, b) => a - b);
  const contiguous = sorted.every((v, i) => i === 0 || v === sorted[i - 1] + 1);
  if (sorted.length === 1) return `GPU ${sorted[0]}`;
  return contiguous ? `GPU ${sorted[0]}–${sorted.at(-1)}` : `GPU ${sorted.join(", ")}`;
}

function taskLabel(task) {
  return task ? `#${task.id}「${task.name}」` : "";
}

function gpuBadge(count) {
  const badge = el("span", "gpu-badge");
  const pips = el("span", "gpu-pips");
  pips.setAttribute("aria-hidden", "true");
  for (let i = 0; i < count; i += 1) pips.append(el("span", "gpu-pip"));
  badge.append(el("span", "", `${count} 卡`), pips);
  return badge;
}

function statusPill(status) {
  return el("span", `status-pill status-${status}`, `${status} · ${STATUS_LABELS[status] || status}`);
}

function describeEstimateSource(estimate) {
  if (!estimate) return "";
  if (estimate.source === "gpu") return `${estimate.samples} 个同规格已完成任务的中位数`;
  if (estimate.source === "overall") return `参考全部 ${estimate.samples} 个已完成任务的中位数`;
  return "暂无已完成任务，按默认假设时长";
}

function confidenceLevel() {
  const samples = state.runtime?.overall?.samples ?? 0;
  if (samples >= 5) return { level: "high", text: `置信度较高 · ${samples} 个样本` };
  if (samples >= 1) return { level: "mid", text: `置信度一般 · ${samples} 个样本` };
  return { level: "low", text: "置信度低 · 默认假设" };
}

/* -------------------- Event Log & Task History -------------------- */
function pushEvent(kind, badge, message) {
  state.events.unshift({ time: formatClock(), kind, badge, message });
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

function recordTaskHistory(taskId, status, text) {
  if (!state.taskHistory.has(taskId)) state.taskHistory.set(taskId, []);
  const list = state.taskHistory.get(taskId);
  list.push({ time: formatClock(), status, text });
  if (list.length > 20) list.shift();
}

/* -------------------- Connection, Countdown & Alerts -------------------- */
function updateConnectionBadge() {
  const badge = els.connectionBadge;
  badge.classList.remove("is-online", "is-offline", "is-paused", "is-connecting");

  if (state.connected === false) {
    badge.classList.add("is-offline");
    els.connectionText.textContent = state.failures > 1 ? `服务连接异常 · 已失败 ${state.failures} 次` : "服务连接异常";
  } else if (state.connected === true) {
    if (els.autoPoll.checked && !document.hidden) {
      badge.classList.add("is-online");
      els.connectionText.textContent = `已连接 · 每 ${prefs.pollMs / 1000} 秒同步`;
    } else {
      badge.classList.add("is-paused");
      els.connectionText.textContent = document.hidden ? "已连接 · 页面隐藏暂停" : "已连接 · 实时刷新已暂停";
    }
  } else {
    badge.classList.add("is-connecting");
    els.connectionText.textContent = "正在连接服务…";
  }

  updateSyncAgo();
  els.stalePill.hidden = !(state.connected === false && state.overview !== null);
}

function updateSyncAgo() {
  if (!state.lastSyncAt) {
    els.lastSync.textContent = "";
    return;
  }
  const ago = Math.max(0, Date.now() - state.lastSyncAt.getTime());
  els.lastSync.textContent =
    ago < 3000 ? `同步于 ${formatClock(state.lastSyncAt)}` : `${fmt(ago)}前同步`;
  els.lastSync.title = `最近一次成功同步：${formatClock(state.lastSyncAt)}`;
}

function startPollProgress(delay) {
  const fill = els.pollProgressFill;
  fill.classList.toggle("is-backoff", state.failures > 0);
  fill.style.transition = "none";
  fill.style.width = "0%";
  void fill.offsetWidth; // restart transition
  fill.style.transition = `width ${delay}ms linear`;
  fill.style.width = "100%";
}

function stopPollProgress() {
  const fill = els.pollProgressFill;
  fill.style.transition = "none";
  fill.style.width = "0%";
}

function updatePollCountdown() {
  let text = "";
  if (!els.autoPoll.checked) {
    text = "已暂停";
  } else if (document.hidden) {
    text = "页面隐藏，已暂停";
  } else if (state.nextPollAt !== null) {
    const seconds = Math.max(0, Math.ceil((state.nextPollAt - Date.now()) / 1000));
    text = state.failures > 0 ? `${seconds} 秒后第 ${state.failures} 次重试` : `${seconds} 秒后刷新`;
  }
  els.pollCountdown.textContent = text;
  els.pollCountdown.classList.toggle("is-backoff", state.failures > 0);
}

function showReadError(title, detail) {
  els.readErrorTitle.textContent = title;
  els.readErrorDetail.textContent = detail;
  els.readError.hidden = false;
}

function clearReadError() {
  els.readError.hidden = true;
}

function updateDocumentTitle() {
  if (state.connected === false) {
    document.title = `⚠ 连接异常 · ${BASE_TITLE}`;
    return;
  }
  const tasks = state.overview?.tasks || [];
  const queued = tasks.filter((t) => t.status === "QUEUED").length;
  const running = tasks.filter((t) => t.status === "RUNNING").length;
  document.title = running || queued ? `(${running} 运行 · ${queued} 排队) ${BASE_TITLE}` : BASE_TITLE;
}

/* -------------------- Model & Live Fields -------------------- */
function computeModel() {
  const overview = state.overview;
  if (!overview) return;
  const now = nowMs();
  state.runtime = M.buildRuntimeModel(overview.tasks, prefs.defaultRuntimeMs);
  state.sim = inCluster() ? null : M.simulateSchedule({
    tasks: overview.tasks,
    nodes: overview.nodes,
    now,
    runtime: state.runtime,
    slotLayout: state.slotLayout,
    policy: overview.scheduling_policy,
  });
}

function live(kind, taskId, className = "") {
  const span = el("span", `live ${className}`.trim());
  span.dataset.live = kind;
  if (taskId !== undefined && taskId !== null) span.dataset.liveId = String(taskId);
  span.textContent = liveText(kind, taskId);
  return span;
}

function liveProgress(taskId, className = "mini-progress") {
  const track = el("span", className);
  const fill = el("span", "mini-progress-fill");
  fill.dataset.live = "progress";
  fill.dataset.liveId = String(taskId);
  track.append(fill);
  applyProgress(fill, taskId);
  return track;
}

function applyProgress(fill, taskId) {
  const info = state.sim?.running.get(taskId);
  const now = nowMs();
  const progress = info && now > info.start ? Math.min(1, (now - info.start) / (info.estEnd - info.start)) : 0;
  fill.style.width = `${Math.round(progress * 100)}%`;
  fill.classList.toggle("is-overdue", Boolean(info?.overdue));
}

function liveText(kind, id) {
  const now = nowMs();
  const task = id !== undefined ? state.taskMap.get(id) : undefined;
  const sim = state.sim;
  switch (kind) {
    case "waited":
      return task ? fmt(M.waitedMs(task, now)) : "—";
    case "runtime":
      return task ? fmt(M.runtimeMs(task, now)) : "—";
    case "eta-wait": {
      const q = sim?.queued.get(id);
      if (!q) return "—";
      if (q.estStart === null) return "无法估算";
      const wait = q.estStart - now;
      return wait < 1000 ? "即将开始" : `约 ${fmt(wait)}`;
    }
    case "eta-start": {
      const q = sim?.queued.get(id);
      return q && q.estStart !== null ? formatClockMs(q.estStart) : "—";
    }
    case "remaining": {
      const r = sim?.running.get(id);
      if (!r) return "—";
      const remaining = fmt(r.estEnd - now);
      return r.overdue ? `已超出预估，暂按约 ${remaining}` : `约 ${remaining}`;
    }
    case "remaining-short": {
      const r = sim?.running.get(id);
      if (!r) return "";
      return r.overdue ? "超出预估" : `剩 ${fmt(r.estEnd - now)}`;
    }
    case "est-end": {
      const r = sim?.running.get(id);
      return r ? formatClockMs(r.estEnd) : "—";
    }
    default:
      return "";
  }
}

function updateLiveFields(root = document) {
  for (const node of root.querySelectorAll("[data-live]")) {
    const kind = node.dataset.live;
    const id = node.dataset.liveId !== undefined ? taskIdFromText(node.dataset.liveId) : undefined;
    if (kind === "progress") {
      applyProgress(node, id);
      continue;
    }
    const text = liveText(kind, id);
    if (node.textContent !== text) node.textContent = text;
  }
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

  const { nodes, tasks, scheduling_policy: policy } = state.overview;
  if (inCluster()) {
    box.textContent = `Job 将在一个 Pod 中申请 ${count} 张 GPU，节点由 Kubernetes 调度器选择。`;
    return;
  }
  const totalFree = nodes.reduce((sum, n) => sum + n.free, 0);
  const maxSingleFree = nodes.reduce((max, n) => Math.max(max, n.free), 0);
  const fit = M.bestFitNode(Object.fromEntries(nodes.map((n) => [n.node_id, n.available_to_new])), count);

  if (fit) {
    box.classList.add("is-ready");
    box.textContent = `资源充足 · 预计立即分配至 ${fit.node} 运行（分配后该节点剩余 ${fit.left} 张可分配卡）。`;
    return;
  }

  // Predict where a brand-new task would land by appending it to the queue.
  const sim = M.simulateSchedule({
    tasks,
    nodes,
    now: state.sim.now,
    runtime: state.runtime,
    slotLayout: state.slotLayout,
    policy,
    extraTasks: [{ id: VIRTUAL_TASK_ID, name: "新任务", gpu_count: count, status: "QUEUED" }],
  });
  const q = sim.queued.get(VIRTUAL_TASK_ID);
  const queuedCount = tasks.filter((t) => t.status === "QUEUED").length;
  box.classList.add("is-queued");
  box.textContent =
    maxSingleFree >= count
      ? "当前调度策略优先保障前序任务，本次提交预计排队。"
      : totalFree >= count
      ? `单节点资源不足（碎片化）· 集群共空闲 ${totalFree} 卡，但最大单节点仅剩 ${maxSingleFree} 卡，无法单节点承接 ${count} 卡；提交后将进入 QUEUED。`
      : `资源不足将排队 · 当前最大单节点空闲 ${maxSingleFree} 卡（集群总空闲 ${totalFree} 卡）；提交后将进入 QUEUED，待资源释放自动补位。`;
  if (q && q.estStart !== null) {
    const wait = el("time", "", fmt(q.estStart - nowMs()));
    wait.dateTime = new Date(q.estStart).toISOString();
    box.append(` 预计排在第 ${q.rank} 位，等待约 `, wait, `（≈ ${formatClockMs(q.estStart)} 在 ${q.node} 启动，${confidenceLevel().text}）。`);
  } else if (queuedCount) {
    box.append(` 将排在 ${queuedCount} 个任务之后。`);
  }
}
