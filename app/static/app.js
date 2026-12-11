"use strict";

/* ==========================================================================
 * GPU 调度控制台前端
 * - 数据源：GET /api/overview（任务 + 节点快照），GET /api/tasks/{id}
 * - 排队原因 / 预估等待：在模拟模式按当前调度策略推演
 * - 实时刷新：可调间隔轮询 + 失败指数退避 + 请求超时 + 页面隐藏暂停
 *             + 快照指纹去重渲染 + 每秒本地计时 + 跨标签页广播
 * ========================================================================== */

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
const QUEUED_REASON = "已排队，暂无单个节点有足够的空闲 GPU。";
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
  QUEUED: "排队中",
  COMPLETED: "已完成",
  CANCELED: "已取消",
  CANCELING: "取消中",
  FINISHING: "等待结果",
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
    sortKey: "id",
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
  if (!SORT_LABELS[prefs.sortKey]) prefs.sortKey = "id";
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
  pendingSubmission: null,
  pendingTaskIds: new Set(),
  highlightedTaskIds: new Set(),
  events: [],
  taskHistory: new Map(),
  utilHistory: loadJSON(sessionStore, HISTORY_KEY, []),
  hoverTaskId: null,

  activeDetailTaskId: null,
  detailSyncing: false,
  bootHashHandled: false,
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

/* -------------------- API -------------------- */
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
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new ApiError(`请求超时（${REQUEST_TIMEOUT_MS / 1000} 秒内未响应），将自动退避重试。`, { status: 0 });
    }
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
    if (context.isCreate && !Number.isSafeInteger(body?.id) &&
        !(typeof body?.id === "string" && /^[1-9]\d*$/.test(body.id))) {
      throw new ApiError("未收到完整的任务记录，可在当前页面用原参数重试。");
    }
    return { status: response.status, data: body, headers: response.headers };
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

/* -------------------- KPI Cards -------------------- */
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
    els.kpiMaxSingleMeta.textContent = `集群共空 ${totalFree} 卡，单节点最多空闲 ${maxSingleFree} 卡`;
  } else {
    els.kpiMaxSingleMeta.textContent = `单节点最多空闲 ${maxSingleFree} 卡`;
  }

  const counts = { RUNNING: 0, QUEUED: 0, FINISHING: 0, COMPLETED: 0, CANCELED: 0, CANCELING: 0, FAILED: 0 };
  for (const t of tasks) counts[t.status] = (counts[t.status] || 0) + 1;

  els.kpiActiveTasks.textContent = `${counts.RUNNING} 运行 · ${counts.QUEUED} 排队`;
  els.kpiQueueCard.classList.toggle("has-queue", counts.QUEUED > 0);
  const head = tasks.filter((t) => t.status === "QUEUED").sort(M.compareTaskIds)[0];
  if (inCluster()) {
    els.kpiActiveMeta.textContent = `Kubernetes Job · ${counts.FINISHING} 个等待结果 · ${counts.CANCELING} 个正在取消`;
  } else if (head) {
    els.kpiActiveMeta.replaceChildren(
      document.createTextNode(`队首 #${head.id}「${head.name}」需 ${head.gpu_count} 卡 · 预计等待 `),
      live("eta-wait", head.id, "kpi-live")
    );
  } else {
    els.kpiActiveMeta.textContent = "等待队列为空";
  }

  els.kpiTerminalTasks.textContent = `${counts.COMPLETED} 完成 · ${counts.CANCELED} 取消`;
  if (inCluster()) els.kpiTerminalTasks.textContent += ` · ${counts.FAILED} 失败`;
  const median = state.runtime?.overall;
  els.kpiTerminalMeta.textContent = median
    ? `共 ${tasks.length} 个任务 · 运行时长中位数 ${fmt(median.ms)}`
    : `共记录 ${tasks.length} 个任务`;
}

/* -------------------- Cluster Visualization -------------------- */
function renderCluster(overview) {
  renderUtilRing(overview);
  renderClusterLegend(overview);
  renderSparkline();
  renderNodes(overview);
  applyClusterView();
}

function renderUtilRing(overview) {
  const { nodes } = overview;
  const cap = nodes.reduce((s, n) => s + n.capacity, 0);
  const used = nodes.reduce((s, n) => s + n.used, 0);
  const pct = cap ? used / cap : 0;
  const size = 132;
  const r = 52;
  const c = 2 * Math.PI * r;

  const svg = svgEl("svg", { viewBox: `0 0 ${size} ${size}`, width: size, height: size, role: "img" });
  svg.setAttribute("aria-label", `集群 GPU 利用率 ${Math.round(pct * 100)}%`);
  svg.append(
    svgEl("circle", { cx: size / 2, cy: size / 2, r, class: "ring-track" }),
  );

  // One arc per node so the ring also shows where the load sits.
  let offset = 0;
  nodes.forEach((node, idx) => {
    if (!node.used || !cap) return;
    const len = (node.used / cap) * c;
    svg.append(
      svgEl("circle", {
        cx: size / 2,
        cy: size / 2,
        r,
        class: `ring-arc ring-arc-${idx % 3}`,
        "stroke-dasharray": `${Math.max(len - 2, 0.5)} ${c}`,
        "stroke-dashoffset": -offset,
        transform: `rotate(-90 ${size / 2} ${size / 2})`,
      })
    );
    offset += len;
  });

  const center = svgEl("text", { x: size / 2, y: size / 2 - 2, class: "ring-value", "text-anchor": "middle" });
  center.textContent = `${Math.round(pct * 100)}%`;
  const sub = svgEl("text", { x: size / 2, y: size / 2 + 18, class: "ring-sub", "text-anchor": "middle" });
  sub.textContent = `${used}/${cap} 卡在用`;
  svg.append(center, sub);
  els.clusterRing.replaceChildren(svg);
}

function renderClusterLegend(overview) {
  const { nodes, tasks } = overview;
  const cap = nodes.reduce((s, n) => s + n.capacity, 0);
  const used = nodes.reduce((s, n) => s + n.used, 0);
  const free = nodes.reduce((s, n) => s + n.free, 0);
  const maxFree = nodes.reduce((m, n) => Math.max(m, n.free), 0);
  const running = tasks.filter((t) => t.status === "RUNNING");
  const waitingForGpu = tasks.filter((t) => t.status === "QUEUED" && t.node_id === null);
  const demand = waitingForGpu.reduce((s, t) => s + t.gpu_count, 0);
  const pressure = cap ? Math.round(((used + demand) / cap) * 100) : 0;

  const item = (swatch, label, value, note, extraClass = "") => {
    const li = el("li", `legend-item ${extraClass}`.trim());
    li.append(
      el("i", `legend-swatch ${swatch}`),
      el("span", "legend-label", label),
      el("strong", "legend-value", value)
    );
    if (note) li.append(el("span", "legend-note", note));
    return li;
  };

  const nodeLines = nodes.map((n, idx) =>
    item(`swatch-node-${idx % 3}`, n.node_id, `${n.used}/${n.capacity}`, n.free ? `空闲 ${n.free} 卡` : "已满载")
  );

  els.clusterLegend.replaceChildren(
    ...nodeLines,
    item("swatch-free", "空闲", `${free} 卡`, `最大单节点 ${maxFree} 卡`),
    item("swatch-queue", "排队需求", `${demand} 卡`, `${waitingForGpu.length} 个任务等待分配`, demand ? "is-warn" : ""),
    item(
      "swatch-pressure",
      "需求压力",
      `${pressure}%`,
      pressure > 100 ? "需求已超过集群总容量" : `${running.length} 个任务运行中`,
      pressure > 100 ? "is-warn" : ""
    )
  );
}

function recordUtilHistory(overview) {
  const cap = overview.nodes.reduce((s, n) => s + n.capacity, 0);
  const used = overview.nodes.reduce((s, n) => s + n.used, 0);
  const queued = overview.tasks.filter((t) => t.status === "QUEUED").length;
  const point = { t: Date.now(), util: cap ? used / cap : 0, queued };
  const last = state.utilHistory.at(-1);
  if (last && point.t - last.t < 800) {
    state.utilHistory[state.utilHistory.length - 1] = point;
  } else {
    state.utilHistory.push(point);
  }
  if (state.utilHistory.length > MAX_HISTORY_POINTS) {
    state.utilHistory.splice(0, state.utilHistory.length - MAX_HISTORY_POINTS);
  }
  saveJSON(sessionStore, HISTORY_KEY, state.utilHistory);
}

function renderSparkline() {
  const data = state.utilHistory;
  const w = 240;
  const h = 64;
  if (data.length < 2) {
    els.utilSparkline.replaceChildren(el("div", "sparkline-empty", "正在采集趋势数据…"));
    els.sparklineRange.textContent = "";
    return;
  }
  const t0 = data[0].t;
  const t1 = data.at(-1).t;
  const span = Math.max(t1 - t0, 1);
  const maxQ = Math.max(...data.map((d) => d.queued));
  const x = (t) => ((t - t0) / span) * w;
  const yU = (u) => h - 4 - u * (h - 8);
  const yQ = (q) => h - 4 - (q / (maxQ || 1)) * (h - 8);

  const utilPts = data.map((d) => `${x(d.t).toFixed(1)},${yU(d.util).toFixed(1)}`);
  let queuePath = `M${x(data[0].t).toFixed(1)},${yQ(data[0].queued).toFixed(1)}`;
  for (let i = 1; i < data.length; i += 1) {
    queuePath += ` H${x(data[i].t).toFixed(1)} V${yQ(data[i].queued).toFixed(1)}`;
  }

  const svg = svgEl("svg", { viewBox: `0 0 ${w} ${h}`, preserveAspectRatio: "none", class: "sparkline-svg" });
  svg.append(
    svgEl("line", { x1: 0, x2: w, y1: yU(1), y2: yU(1), class: "spark-grid" }),
    svgEl("line", { x1: 0, x2: w, y1: yU(0.5), y2: yU(0.5), class: "spark-grid" }),
    svgEl("polygon", { points: `0,${h} ${utilPts.join(" ")} ${w},${h}`, class: "spark-area" }),
    svgEl("polyline", { points: utilPts.join(" "), class: "spark-line" }),
    svgEl("path", { d: queuePath, class: "spark-queue" })
  );
  const last = data.at(-1);
  const title = svgEl("title");
  title.textContent = `当前利用率 ${Math.round(last.util * 100)}%，排队 ${last.queued} 个（峰值 ${maxQ} 个）`;
  svg.append(title);
  els.utilSparkline.replaceChildren(svg);
  els.sparklineRange.textContent = `近 ${fmt(span)} · 峰值排队 ${maxQ}`;
}

function nextProjectedBySlot() {
  const map = new Map();
  for (const seg of state.sim?.segments || []) {
    if (seg.kind !== "projected") continue;
    const key = `${seg.node}:${seg.slot}`;
    const prev = map.get(key);
    if (!prev || seg.start < prev.start) map.set(key, seg);
  }
  return map;
}

function buildNodeCard(node, nextBySlot) {
  const tasks = state.overview.tasks;
  const policy = state.overview.scheduling_policy;
  const reservation = policy === "fair_backfill" && node.available_to_new < node.free
    ? tasks.find((task) => task.status === "QUEUED")
    : null;
  const runningOnNode = tasks
    .filter((t) => t.status === "RUNNING" && t.node_id === node.node_id)
    .sort(M.compareTaskIds);
  const card = el("article", "node-card");
  const pct = node.capacity > 0 ? Math.round((node.used / node.capacity) * 100) : 0;
  const isFull = node.free === 0;
  const isIdle = node.used === 0;
  if (isFull) card.classList.add("is-full");

  const top = el("div", "node-card-top");
  const nameGroup = el("div", "node-name-group");
  nameGroup.append(el("h3", "node-id", node.node_id), el("span", "node-capacity-tag", `总量 ${node.capacity} GPU`));
  top.append(
    nameGroup,
    el(
      "span",
      `node-status-pill ${isFull ? "is-full" : isIdle ? "is-idle" : "is-busy"}`,
      isFull ? "已满载" : isIdle ? "完全空闲" : "运行中"
    )
  );

  const metrics = el("div", "node-metrics");
  const freePrimary = el("div", "node-free-primary");
  freePrimary.append(document.createTextNode(`空闲 ${node.free} `), el("span", "", `/ ${node.capacity} GPU`));
  const availability = inCluster() ? `${pct}%` : `新任务可用 ${node.available_to_new} 卡`;
  metrics.append(freePrimary, el("div", "node-usage-sub", `已用 ${node.used} · ${availability}`));

  const track = el("div", "progress-track");
  track.setAttribute("role", "progressbar");
  track.setAttribute("aria-label", `${node.node_id} GPU 使用率`);
  track.setAttribute("aria-valuemin", "0");
  track.setAttribute("aria-valuemax", String(node.capacity));
  track.setAttribute("aria-valuenow", String(node.used));
  const fill = el("div", `progress-fill${isFull ? " is-full" : ""}`);
  fill.style.width = `${pct}%`;
  track.append(fill);

  // Simulation exposes logical slot IDs. Kubernetes reports aggregate requests.
  const slotsGrid = el("div", "gpu-slots");
  slotsGrid.classList.add(node.capacity > 2 ? "cols-2" : "cols-1");
  const layout = (state.slotLayout && state.slotLayout[node.node_id]) || [];

  for (let idx = 0; !inCluster() && idx < node.capacity; idx += 1) {
    const key = `${node.node_id}:${idx}`;
    const taskId = layout[idx] ?? null;
    const task = taskId !== null ? state.taskMap.get(taskId) : null;
    const next = nextBySlot.get(key);
    const nextTask = next ? state.taskMap.get(next.taskId) : null;
    let slot;

    if (task) {
      const info = state.sim?.running.get(task.id);
      slot = el("button", "gpu-slot is-occupied");
      slot.type = "button";
      slot.dataset.taskId = String(task.id);
      slot.dataset.openDetail = String(task.id);
      applyPalette(slot, task.id);
      if (info?.overdue) slot.classList.add("is-overdue");
      slot.title = `GPU ${idx} · ${taskLabel(task)} · 点击查看详情`;

      const head = el("span", "gpu-slot-head");
      head.append(el("span", "gpu-slot-index", `GPU ${idx}`), el("span", "gpu-slot-tag", `#${task.id}`));
      const meta = el("span", "gpu-slot-meta");
      meta.append(live("runtime", task.id), el("span", "dot-sep", "·"), live("remaining-short", task.id));
      slot.append(head, el("span", "gpu-slot-label", task.name), meta, liveProgress(task.id, "slot-progress"));
      if (nextTask) {
        slot.append(el("span", "gpu-slot-next", `预计接续 #${nextTask.id} ${nextTask.name}`));
      }
    } else {
      slot = el("div", "gpu-slot is-free");
      const head = el("span", "gpu-slot-head");
      head.append(el("span", "gpu-slot-index", `GPU ${idx}`));
      let slotLabel = "空闲可用";
      if (reservation && idx < reservation.gpu_count) slotLabel = `为 #${reservation.id} 预留`;
      else if (policy === "fifo" && node.available_to_new === 0) slotLabel = "等待队首调度";
      slot.append(head, el("span", "gpu-slot-label", slotLabel));
      if (nextTask) {
        slot.classList.add("is-reserved");
        slot.dataset.taskId = String(nextTask.id);
        slot.dataset.openDetail = String(nextTask.id);
        applyPalette(slot, nextTask.id);
        slot.title = `排队任务 ${taskLabel(nextTask)} 预计使用此 GPU`;
        const nextLine = el("span", "gpu-slot-next");
        nextLine.append(document.createTextNode(`预计接续 #${nextTask.id} · `), live("eta-wait", nextTask.id));
        slot.append(nextLine);
      }
    }
    if (state.changedSlots.has(key)) slot.classList.add("is-changed");
    slotsGrid.append(slot);
  }

  const runningList = el("div", "node-running-list");
  if (runningOnNode.length) {
    runningList.append(el("span", "", "当前承载："));
    for (const task of runningOnNode) {
      const chip = el("button", "task-chip");
      chip.type = "button";
      chip.dataset.taskId = String(task.id);
      chip.dataset.openDetail = String(task.id);
      chip.append(el("code", "", `#${task.id}`), document.createTextNode(`${task.name} (${task.gpu_count}卡)`));
      runningList.append(chip);
    }
  } else {
    runningList.textContent = "当前无运行中任务";
  }

  card.append(top, metrics, track);
  if (!inCluster()) card.append(slotsGrid);
  card.append(runningList);
  return card;
}

function renderNodes(overview) {
  const nextBySlot = nextProjectedBySlot();
  els.nodesContainer.replaceChildren(...overview.nodes.map((node) => buildNodeCard(node, nextBySlot)));
  if (inCluster() && !overview.nodes.length) {
    els.nodesContainer.append(el("p", "panel-caption", "集群节点尚未上报可分配的 NVIDIA GPU。"));
  }
  state.changedSlots = new Set();
}

function pickTickStep(spanMs) {
  const steps = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400].map(
    (s) => s * 1000
  );
  return steps.find((s) => spanMs / s <= 8) || steps.at(-1);
}

function formatTick(ms) {
  const s = Math.round(ms / 1000);
  if (s % 60 !== 0) return `+${s}秒`;
  const m = s / 60;
  if (m < 60) return `+${m}分`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `+${h}时${rm}分` : `+${h}小时`;
}

function fitText(text, maxPx) {
  let width = 0;
  let out = "";
  for (const ch of text) {
    const w = ch.charCodeAt(0) > 255 ? 11 : 6.4;
    if (width + w > maxPx - 8) return out ? `${out}…` : "";
    width += w;
    out += ch;
  }
  return out;
}

function renderTimeline() {
  const container = els.timeline;
  if (!state.overview || !state.sim || container.hidden) return;
  const { nodes } = state.overview;
  const sim = state.sim;
  const now = nowMs();

  if (!sim.segments.length) {
    container.replaceChildren(
      el("div", "timeline-empty", "集群当前没有运行或排队中的任务。提交任务后，这里会按 Best Fit 推演每张 GPU 的占用时间线。")
    );
    return;
  }

  const width = Math.max(container.clientWidth || 0, 560);
  const labelW = 96;
  const padR = 18;
  const rowH = 26;
  const headerH = 24;
  const groupGap = 10;
  const plotW = width - labelW - padR;
  const spanMs = Math.max(sim.horizon - now, 60 * 1000) * 1.06;
  const step = pickTickStep(spanMs);
  const x = (ms) => labelW + ((ms - now) / spanMs) * plotW;

  const rowY = new Map();
  let y = headerH;
  nodes.forEach((node, nIdx) => {
    for (let s = 0; s < node.capacity; s += 1) {
      rowY.set(`${node.node_id}:${s}`, y);
      y += rowH;
    }
    if (nIdx < nodes.length - 1) y += groupGap;
  });
  const height = y + 6;

  const svg = svgEl("svg", {
    viewBox: `0 0 ${width} ${height}`,
    width: "100%",
    height,
    class: "timeline-svg",
    role: "img",
  });
  svg.setAttribute("aria-label", "按 Best Fit 推演的 GPU 占用时间线");

  const defs = svgEl("defs");
  const pattern = svgEl("pattern", {
    id: "tl-stripes",
    width: 6,
    height: 6,
    patternUnits: "userSpaceOnUse",
    patternTransform: "rotate(45)",
  });
  pattern.append(svgEl("rect", { width: 3, height: 6, class: "tl-stripe" }));
  defs.append(pattern);
  svg.append(defs);

  // Node groups & slot rows
  let gy = headerH;
  nodes.forEach((node) => {
    const gh = node.capacity * rowH;
    svg.append(svgEl("rect", { x: 0, y: gy, width, height: gh, class: "tl-group-bg", rx: 6 }));
    const nodeLabel = svgEl("text", { x: 10, y: gy + gh / 2 + 4, class: "tl-node-label" });
    nodeLabel.textContent = node.node_id;
    svg.append(nodeLabel);
    for (let s = 0; s < node.capacity; s += 1) {
      const ry = gy + s * rowH;
      const slotLabel = svgEl("text", { x: labelW - 8, y: ry + rowH / 2 + 4, class: "tl-slot-label", "text-anchor": "end" });
      slotLabel.textContent = `GPU ${s}`;
      svg.append(slotLabel);
      if (s > 0) svg.append(svgEl("line", { x1: labelW, x2: width - padR, y1: ry, y2: ry, class: "tl-row-line" }));
    }
    gy += gh + groupGap;
  });

  // Time grid
  for (let t = 0; t <= spanMs; t += step) {
    const gx = x(now + t);
    svg.append(svgEl("line", { x1: gx, x2: gx, y1: headerH - 4, y2: height - 4, class: "tl-grid" }));
    const label = svgEl("text", { x: gx, y: 14, class: "tl-tick", "text-anchor": t === 0 ? "start" : "middle" });
    label.textContent = t === 0 ? "现在" : formatTick(t);
    svg.append(label);
  }

  // Bars
  for (const seg of sim.segments) {
    const top = rowY.get(`${seg.node}:${seg.slot}`);
    if (top === undefined) continue;
    const task = state.taskMap.get(seg.taskId);
    if (!task) continue;
    const palette = paletteFor(seg.taskId);
    const x0 = x(Math.max(now, seg.start));
    const w = Math.max(x(seg.end) - x0, 3);
    const g = svgEl("g", { class: `tl-bar tl-${seg.kind}` });
    g.dataset.taskId = String(seg.taskId);
    g.dataset.openDetail = String(seg.taskId);
    const rect = svgEl("rect", {
      x: x0,
      y: top + 3,
      width: w,
      height: rowH - 6,
      rx: 4,
      fill: seg.kind === "running" ? palette.bg : "#ffffff",
      stroke: palette.border,
    });
    g.append(rect);
    if (seg.overdue) {
      g.append(svgEl("rect", { x: x0, y: top + 3, width: w, height: rowH - 6, rx: 4, fill: "url(#tl-stripes)" }));
    }
    const text = fitText(`#${task.id} ${task.name}${seg.kind === "projected" ? "（预计）" : ""}`, w);
    if (text) {
      const label = svgEl("text", { x: x0 + 6, y: top + rowH / 2 + 4, class: "tl-bar-label", fill: palette.fg });
      label.textContent = text;
      g.append(label);
    }
    const title = svgEl("title");
    title.textContent =
      `${taskLabel(task)} · ${seg.node} GPU ${seg.slot}\n` +
      (seg.kind === "running"
        ? `运行中，预计 ${formatClockMs(seg.end)} 结束${seg.overdue ? "（已超出预计时长）" : ""}`
        : `排队中，预计 ${formatClockMs(seg.start)} 启动、${formatClockMs(seg.end)} 结束`);
    g.append(title);
    svg.append(g);
  }

  // "Now" marker
  svg.append(svgEl("line", { x1: x(now), x2: x(now), y1: headerH - 6, y2: height - 2, class: "tl-now" }));

  const note = el(
    "p",
    "timeline-note",
    `横轴从现在开始，共约 ${fmt(spanMs)}。实线框为运行中任务的预计剩余时间，虚线框为排队任务的预计启动与运行区间，斜纹表示已超出预计时长（${confidenceLevel().text}）。`
  );
  container.replaceChildren(svg, note);
  applyHoverLink();
}

function applyClusterView() {
  const timeline = !inCluster() && prefs.clusterView === "timeline";
  els.nodesContainer.hidden = timeline;
  els.timeline.hidden = !timeline;
  for (const btn of els.clusterViewSwitch.querySelectorAll(".segmented-btn")) {
    const active = btn.dataset.view === prefs.clusterView;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", String(active));
  }
  if (timeline) renderTimeline();
}

/* -------------------- Queue Panel -------------------- */
function renderEstimateBasis() {
  const runtime = state.runtime;
  if (!runtime) {
    els.estimateBasis.replaceChildren();
    return;
  }
  const conf = confidenceLevel();
  const chips = [1, 2, 3, 4].map((g) => {
    const est = runtime.estimate(g);
    const chip = el("span", `basis-chip source-${est.source}`);
    chip.title = describeEstimateSource(est);
    chip.append(el("strong", "", `${g} 卡`), document.createTextNode(` ${fmt(est.ms)}`));
    return chip;
  });
  els.estimateBasis.replaceChildren(
    el("span", "basis-label", "单任务运行时长估算："),
    ...chips,
    el("span", `confidence conf-${conf.level}`, conf.text)
  );
}

function buildQueueItem(task, total) {
  const q = state.sim?.queued.get(task.id);
  const exp = state.explanations.get(task.id);
  const li = el("li", "queue-item");
  li.dataset.taskId = String(task.id);
  li.dataset.openDetail = String(task.id);
  li.tabIndex = 0;
  if (state.highlightedTaskIds.has(task.id)) li.classList.add("is-highlighted");

  const rank = el("div", "queue-rank");
  rank.append(el("span", "queue-rank-num", q ? String(q.rank) : "?"), el("span", "queue-rank-of", `/ ${total}`));

  const main = el("div", "queue-main");
  const title = el("div", "queue-title");
  title.append(el("strong", "queue-name", task.name), el("code", "", `#${task.id}`), gpuBadge(task.gpu_count));
  if (exp) title.append(el("span", `reason-tag reason-${exp.code}`, exp.label));
  main.append(title);
  if (exp) {
    main.append(el("p", "queue-headline", exp.headline));
    const list = el("ul", "queue-details");
    for (const detail of exp.details) list.append(el("li", `detail-${detail.kind}`, detail.text));
    main.append(list);
  }

  const eta = el("div", "queue-eta");
  eta.append(el("span", "eta-label", "预计等待"), live("eta-wait", task.id, "eta-value"));
  if (q && q.estStart !== null) {
    const when = el("span", "eta-sub");
    when.append(document.createTextNode("≈ "), live("eta-start", task.id), document.createTextNode(` 在 ${q.node} 启动`));
    eta.append(when);
  }
  const waited = el("span", "eta-sub");
  waited.append(document.createTextNode("已等待 "), live("waited", task.id));
  eta.append(waited);
  if (q && q.triggers.length) {
    const names = q.triggers.map((id) => `#${id}`).join("、");
    eta.append(el("span", "eta-trigger", `预计使用 ${names} 释放的 GPU`));
  } else if (q && q.estStart !== null && q.estWait < 1000) {
    eta.append(el("span", "eta-trigger", "资源已就绪"));
  }

  li.append(rank, main, eta);
  return li;
}

function renderQueue(overview) {
  if (inCluster()) {
    const waiting = overview.tasks.filter((task) => task.status === "QUEUED")
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || M.compareTaskIds(a, b));
    const items = waiting.map((task) => {
      const item = el("li", "queue-empty");
      const link = el("button", "btn btn-sm btn-ghost", taskLabel(task));
      link.type = "button";
      link.dataset.openDetail = String(task.id);
      item.append(link, el("span", "", task.message || "等待 Job 控制器更新状态"));
      return item;
    });
    els.queueList.replaceChildren(...(items.length ? items : [el("li", "queue-empty", "当前没有等待中的 Job")]));
    return;
  }
  renderEstimateBasis();
  const queued = overview.tasks.filter((t) => t.status === "QUEUED").sort(M.compareTaskIds);
  if (!queued.length) {
    const li = el("li", "queue-empty");
    const nextFree = Array.from(state.sim?.running.values() || []).sort((a, b) => a.estEnd - b.estEnd)[0];
    li.append(el("strong", "", "队列为空"), el("span", "", "新任务只要单节点有足够的可用 GPU 就会立即运行。"));
    if (nextFree) {
      const t = state.taskMap.get(nextFree.taskId);
      const line = el("span", "queue-empty-sub");
      line.append(
        document.createTextNode(`最早释放预计来自 ${taskLabel(t)}（${nextFree.node}，${t?.gpu_count} 卡），`),
        live("remaining", nextFree.taskId)
      );
      li.append(line);
    }
    els.queueList.replaceChildren(li);
    return;
  }
  els.queueList.replaceChildren(...queued.map((t) => buildQueueItem(t, queued.length)));
}

/* -------------------- Task Table -------------------- */
function updateFilterCounts(tasks) {
  const counts = { ALL: tasks.length };
  for (const task of tasks) {
    counts[task.status] = (counts[task.status] || 0) + 1;
  }
  for (const badge of els.statusFilters.querySelectorAll("[data-count]")) {
    badge.textContent = String(counts[badge.dataset.count] ?? 0);
  }
}

function filtersActive() {
  return (
    prefs.status !== "ALL" ||
    prefs.node !== "ALL" ||
    prefs.gpu.length > 0 ||
    state.searchQuery.trim() !== ""
  );
}

function syncFilterControls() {
  for (const btn of els.statusFilters.querySelectorAll(".filter-tab")) {
    const active = btn.dataset.status === prefs.status;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", String(active));
  }
  for (const chip of els.filterGpu.querySelectorAll(".chip-btn")) {
    const active = prefs.gpu.includes(Number(chip.dataset.gpu));
    chip.classList.toggle("is-active", active);
    chip.setAttribute("aria-pressed", String(active));
  }
  if (els.filterNode.querySelector(`option[value="${CSS.escape(prefs.node)}"]`)) {
    els.filterNode.value = prefs.node;
  }

  const value = `${prefs.sortKey}-${prefs.sortDir}`;
  let custom = els.taskSort.querySelector('option[data-custom="1"]');
  const exists = Array.from(els.taskSort.options).some((o) => o.value === value && !o.dataset.custom);
  if (exists) {
    if (custom) custom.remove();
  } else {
    if (!custom) {
      custom = el("option");
      custom.dataset.custom = "1";
      els.taskSort.append(custom);
    }
    custom.value = value;
    custom.textContent = `${SORT_LABELS[prefs.sortKey]} ${prefs.sortDir === "asc" ? "↑" : "↓"}（表头排序）`;
  }
  els.taskSort.value = value;

  for (const btn of els.tasksHead.querySelectorAll(".th-sort")) {
    const active = btn.dataset.sort === prefs.sortKey;
    btn.classList.toggle("is-sorted", active);
    btn.dataset.dir = active ? prefs.sortDir : "";
    btn.closest("th").setAttribute("aria-sort", active ? (prefs.sortDir === "asc" ? "ascending" : "descending") : "none");
  }
  els.resetFilters.hidden = !filtersActive();
}

function syncNodeFilterOptions(nodes) {
  const key = nodes.map((n) => n.node_id).join("|");
  if (key === state.nodeOptionsKey) return;
  state.nodeOptionsKey = key;
  const options = [el("option", "", "全部节点"), el("option", "", "未分配节点")];
  options[0].value = "ALL";
  options[1].value = "NONE";
  for (const node of nodes) {
    const opt = el("option", "", node.node_id);
    opt.value = node.node_id;
    options.push(opt);
  }
  els.filterNode.replaceChildren(...options);
  if (!options.some((o) => o.value === prefs.node)) prefs.node = "ALL";
  els.filterNode.value = prefs.node;
}

function buildTaskRow(task) {
  const row = el("tr", `task-row row-${task.status}`);
  row.dataset.taskId = String(task.id);
  row.dataset.openDetail = String(task.id);
  row.tabIndex = 0;
  if (state.highlightedTaskIds.has(task.id)) row.classList.add("is-highlighted");
  if (state.activeDetailTaskId === task.id) row.classList.add("is-active");

  const q = state.sim?.queued.get(task.id);
  const r = state.sim?.running.get(task.id);

  row.append(el("td", "cell-id", `#${task.id}`));
  row.append(el("td", "cell-name", task.name));

  const gpuCell = el("td");
  gpuCell.append(gpuBadge(task.gpu_count));
  row.append(gpuCell);

  // Status + scheduling explanation
  const statusCell = el("td", "status-cell");
  statusCell.append(statusPill(task.status));
  if (task.job_name && task.message) {
    statusCell.append(el("span", "status-reason", task.message));
  } else if (!task.job_name && task.status === "QUEUED") {
    const exp = state.explanations.get(task.id);
    const reason = el("span", "status-reason");
    if (q) reason.append(el("span", "queue-rank-tag", `队列第 ${q.rank} 位`));
    if (exp) {
      reason.append(el("span", `reason-tag reason-${exp.code}`, exp.label));
      reason.append(document.createTextNode(exp.headline));
    } else {
      reason.append(document.createTextNode(QUEUED_REASON));
    }
    statusCell.append(reason);
    const eta = el("span", "status-eta");
    eta.append(document.createTextNode("预计等待 "), live("eta-wait", task.id, "eta-strong"));
    if (q?.node) eta.append(document.createTextNode(` · 预计落在 ${q.node}`));
    statusCell.append(eta);
  } else if (!task.job_name && task.status === "RUNNING") {
    const run = el("span", "status-run");
    run.append(document.createTextNode("预计剩余 "), live("remaining", task.id));
    statusCell.append(run, liveProgress(task.id));
  } else if (!task.job_name && task.status === "CANCELED" && !task.started_at) {
    statusCell.append(el("span", "status-note", "排队期间取消，未占用 GPU"));
  }
  row.append(statusCell);

  // Node
  const nodeCell = el("td");
  if (task.node_id) {
    nodeCell.append(el("span", "node-pill", task.node_id));
    if (r?.slots.length) nodeCell.append(el("span", "slot-hint", formatSlots(r.slots)));
  } else if (q?.node) {
    nodeCell.append(el("span", "node-predicted", `预计 ${q.node}`));
  } else {
    nodeCell.append(el("span", "node-empty", "—"));
  }
  row.append(nodeCell);

  // Durations
  const durCell = el("td", "duration-cell");
  if (task.status === "QUEUED") {
    const line = el("span", "dur-main");
    line.append(document.createTextNode("已等待 "), live("waited", task.id));
    durCell.append(line);
  } else if (task.status === "RUNNING" || (task.status === "CANCELING" && task.started_at)) {
    const line = el("span", "dur-main");
    line.append(document.createTextNode(task.status === "RUNNING" ? "已运行 " : "启动至今 "), live("runtime", task.id));
    durCell.append(line, el("span", "dur-sub", `排队 ${fmt(M.waitedMs(task, nowMs()))}`));
  } else {
    const runMs = M.runtimeMs(task, nowMs());
    const pendingDuration = task.status === "FINISHING" ? "结束时间待确认" : "未运行";
    durCell.append(
      el("span", "dur-main", runMs !== null ? `运行 ${fmt(runMs)}` : pendingDuration),
      el("span", "dur-sub", `排队 ${fmt(M.waitedMs(task, nowMs()))}`)
    );
  }
  row.append(durCell);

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

function renderTasks(overview, { clockOnly = false } = {}) {
  const { tasks, nodes } = overview;
  syncNodeFilterOptions(nodes);
  const visible = M.filterAndSortTasks(
    tasks,
    {
      status: prefs.status,
      node: prefs.node,
      gpu: prefs.gpu,
      query: state.searchQuery,
      sortKey: prefs.sortKey,
      sortDir: prefs.sortDir,
    },
    { now: nowMs(), sim: state.sim }
  );
  if (clockOnly && visible.every((t, i) => t.id === state.visibleTaskIds[i])) return;
  state.visibleTaskIds = visible.map((t) => t.id);
  if (els.detailDialog.open) updateDetailNav();
  updateFilterCounts(tasks);
  syncFilterControls();

  const queuedCount = tasks.filter((t) => t.status === "QUEUED").length;
  if (queuedCount > 0) {
    const totalFree = nodes.reduce((s, n) => s + n.free, 0);
    const maxSingleFree = nodes.reduce((m, n) => Math.max(m, n.free), 0);
    els.queueNotice.hidden = false;
    els.queueNotice.textContent = inCluster()
      ? `${queuedCount} 个 Job 正在等待调度或容器启动。`
      : `当前有 ${queuedCount} 个任务排队。集群共空闲 ${totalFree} 卡，最大单节点空闲 ${maxSingleFree} 卡。排队原因和预计等待见上方。`;
  } else {
    els.queueNotice.hidden = true;
  }
  els.taskCount.textContent = filtersActive()
    ? `筛选结果 ${visible.length} / ${tasks.length} 条`
    : `共 ${tasks.length} 条`;

  if (!visible.length) {
    const emptyRow = el("tr", "empty-row");
    const cell = el(
      "td",
      "",
      tasks.length === 0 ? "暂无任务记录，可在上方提交首个 GPU 任务。" : "当前筛选条件下没有匹配的任务。"
    );
    cell.colSpan = 8;
    if (tasks.length) {
      const clear = el("button", "btn btn-ghost btn-sm", "清除筛选");
      clear.type = "button";
      clear.addEventListener("click", resetFilters);
      cell.append(document.createTextNode(" "), clear);
    }
    emptyRow.append(cell);
    els.tasksBody.replaceChildren(emptyRow);
    return;
  }
  els.tasksBody.replaceChildren(...visible.map(buildTaskRow));
  applyHoverLink();
}

function resetFilters() {
  prefs.status = "ALL";
  prefs.node = "ALL";
  prefs.gpu = [];
  prefs.sortKey = inCluster() ? "created" : "id";
  prefs.sortDir = "asc";
  state.searchQuery = "";
  els.taskSearch.value = "";
  savePrefs();
  if (state.overview) renderTasks(state.overview);
  else syncFilterControls();
}

/* -------------------- Rendering Orchestration -------------------- */
function renderAll() {
  const overview = state.overview;
  if (!overview) return;
  const cluster = inCluster();
  document.querySelector("#scheduler-caption").textContent = cluster
    ? "Kubernetes 按 Pod 的申请量分配 GPU。已用量包含所有命名空间。"
    : POLICY_LABELS[overview.scheduling_policy];
  document.querySelector("#queue-caption").textContent = cluster
    ? "显示 Kubernetes Job 当前的等待原因。"
    : "按入队顺序展示排队原因与预计等待。运行任务由用户手动结束。";
  els.clusterViewSwitch.hidden = cluster;
  document.querySelector(".slot-legend").hidden = cluster;
  els.defaultRuntime.closest("label").hidden = cluster;
  els.estimateBasis.hidden = cluster;
  for (const status of ["FAILED", "CANCELING", "FINISHING"]) {
    els.statusFilters.querySelector(`[data-status="${status}"]`).hidden = !cluster;
    if (!cluster && prefs.status === status) prefs.status = "ALL";
  }
  for (const value of ["eta-asc", "created-asc", "created-desc"]) {
    els.taskSort.querySelector(`[value="${value}"]`).hidden = value.startsWith("created-") ? !cluster : cluster;
  }
  if (cluster && prefs.sortKey === "eta") prefs.sortKey = "created";
  computeModel();
  renderKpis(overview);
  renderCluster(overview);
  renderQueue(overview);
  renderTasks(overview);
  renderSubmitPreview();
  updateDocumentTitle();
  if (els.detailDialog.open && state.activeDetailTaskId !== null) {
    const task = state.taskMap.get(state.activeDetailTaskId);
    if (task) renderTaskDetailContent(task);
  }
}

function applyHoverLink() {
  for (const node of document.querySelectorAll(".is-linked")) node.classList.remove("is-linked");
  if (state.hoverTaskId === null) return;
  for (const node of document.querySelectorAll(`[data-task-id="${state.hoverTaskId}"]`)) {
    node.classList.add("is-linked");
  }
}

/* -------------------- Snapshot Diff & Highlighting -------------------- */
function markHighlighted(taskIds) {
  if (!taskIds.length) return;
  for (const id of taskIds) state.highlightedTaskIds.add(id);
  window.setTimeout(() => {
    for (const id of taskIds) state.highlightedTaskIds.delete(id);
  }, 2400);
}

function seedTaskHistory(overview) {
  for (const task of overview.tasks) {
    recordTaskHistory(
      task.id,
      task.status,
      `首次观测：${task.status}${task.node_id ? ` @ ${task.node_id}` : ""}`
    );
  }
}

function diffSnapshots(prevOverview, nextOverview, { logExternal = false } = {}) {
  const promoted = [];
  const added = [];
  const changed = [];
  if (!prevOverview) return { promoted, added, changed };

  const prevMap = new Map(prevOverview.tasks.map((t) => [t.id, t]));
  for (const nextTask of nextOverview.tasks) {
    const prevTask = prevMap.get(nextTask.id);
    if (!prevTask) {
      added.push(nextTask);
      recordTaskHistory(
        nextTask.id,
        nextTask.status,
        `提交，状态 ${nextTask.status}${nextTask.node_id ? `，分配至 ${nextTask.node_id}` : "，进入等待队列"}`
      );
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
      recordTaskHistory(
        nextTask.id,
        nextTask.status,
        `自动补位：QUEUED → RUNNING，分配至 ${nextTask.node_id}（排队 ${fmt(M.waitedMs(nextTask, nowMs()))}）`
      );
      if (logExternal) {
        pushEvent(
          "success",
          "自动补位",
          `任务 #${nextTask.id}「${nextTask.name}」已从队列自动调度至 ${nextTask.node_id} 运行（${nextTask.gpu_count} 卡）`
        );
      }
    } else if (prevTask.status !== nextTask.status) {
      changed.push(nextTask);
      recordTaskHistory(nextTask.id, nextTask.status, `${prevTask.status} → ${nextTask.status}`);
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

function updateSlotLayout(nextOverview, { flashChanges }) {
  const prevLayout = state.slotLayout;
  state.slotLayout = inCluster() ? {} : M.assignStickySlots(prevLayout, nextOverview.nodes, nextOverview.tasks);
  state.changedSlots = new Set();
  if (flashChanges && prevLayout) {
    for (const [node, slots] of Object.entries(state.slotLayout)) {
      slots.forEach((id, idx) => {
        const before = prevLayout[node] ? prevLayout[node][idx] ?? null : null;
        if (before !== id) state.changedSlots.add(`${node}:${idx}`);
      });
    }
  }
  saveJSON(sessionStore, LAYOUT_KEY, state.slotLayout);
}

/* -------------------- Data Sync & Polling -------------------- */
function currentPollDelay() {
  if (state.failures > 0) {
    return Math.min(prefs.pollMs * 2 ** state.failures, MAX_BACKOFF_MS);
  }
  return prefs.pollMs;
}

function scheduleNextPoll() {
  if (state.pollTimer !== null) {
    window.clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  if (!els.autoPoll.checked || document.hidden) {
    state.nextPollAt = null;
    stopPollProgress();
    updatePollCountdown();
    return;
  }
  const delay = currentPollDelay();
  state.nextPollAt = Date.now() + delay;
  state.pollTimer = window.setTimeout(() => {
    refreshOverview({ source: "poll" });
  }, delay);
  startPollProgress(delay);
  updatePollCountdown();
}

function updateClockSkew(headers) {
  const header = headers && headers.get("date");
  if (!header) return;
  const server = Date.parse(header);
  if (Number.isNaN(server)) return;
  const skew = server - Date.now();
  // The Date header has 1 s resolution; only correct clearly skewed clocks.
  state.clockSkewMs = Math.abs(skew) > 2000 ? skew : 0;
}

async function refreshOverview({ source = "manual" } = {}) {
  const revision = ++state.latestRefresh;
  if (source === "manual") {
    els.refreshBtn.disabled = true;
  }
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const { data: nextOverview, headers } = await apiRequest("/api/overview", {
      signal: controller.signal,
      cache: "no-store",
    });
    if (revision !== state.latestRefresh) return null;
    updateClockSkew(headers);

    const wasOffline = state.connected === false;
    const isInitial = state.overview === null;
    const prevOverview = state.overview;
    const signature = JSON.stringify(nextOverview);
    const changed = signature !== state.signature;

    state.overview = nextOverview;
    if (isInitial && inCluster() && prefs.sortKey === "id") prefs.sortKey = "created";
    state.signature = signature;
    state.connected = true;
    state.failures = 0;
    state.lastSyncAt = new Date();
    clearReadError();
    recordUtilHistory(nextOverview);

    let diff = { promoted: [], added: [], changed: [] };
    if (changed) {
      state.taskMap = new Map(nextOverview.tasks.map((t) => [t.id, t]));
      diff = diffSnapshots(prevOverview, nextOverview, {
        logExternal: source === "poll" || source === "broadcast" || source === "focus",
      });
      if (isInitial) seedTaskHistory(nextOverview);
      markHighlighted([...diff.promoted.map((t) => t.id), ...diff.added.map((t) => t.id)]);
      updateSlotLayout(nextOverview, { flashChanges: !isInitial });
      state.explanations = new Map(
        (inCluster() ? [] : nextOverview.tasks)
          .filter((t) => t.status === "QUEUED")
          .map((t) => [t.id, M.explainQueued(t, nextOverview.nodes, nextOverview.tasks, nextOverview.scheduling_policy)])
      );
      renderAll();
    } else {
      // Snapshot unchanged: keep the DOM (hover, focus, selection) and only tick live values.
      refreshProjectionClock();
      renderSparkline();
      updateDocumentTitle();
    }
    updateConnectionBadge();

    if (isInitial) {
      const runningCount = nextOverview.tasks.filter((t) => t.status === "RUNNING").length;
      const queuedCount = nextOverview.tasks.filter((t) => t.status === "QUEUED").length;
      pushEvent(
        "info",
        "已同步",
        `已连接后端服务：共 ${nextOverview.tasks.length} 条任务（${runningCount} 运行 / ${queuedCount} 排队）`
      );
      handleBootHash();
    } else if (wasOffline) {
      pushEvent(
        "success",
        "连接恢复",
        `后端服务连接已恢复，已重新加载 ${nextOverview.tasks.length} 条持久化任务记录`
      );
    }

    return { overview: nextOverview, diff, changed };
  } catch (error) {
    if (revision !== state.latestRefresh) return null;
    const wasOnline = state.connected !== false;
    state.connected = false;
    state.failures += 1;
    updateConnectionBadge();
    updateDocumentTitle();

    const retryIn = els.autoPoll.checked ? ` 将在 ${Math.round(currentPollDelay() / 1000)} 秒后自动重试。` : "";
    showReadError(
      error.status === 0 ? "后端服务不可达" : `集群总览获取失败 (HTTP ${error.status})`,
      `${error.message}${retryIn}`
    );
    if (wasOnline) {
      pushEvent("error", "连接异常", `读取 /api/overview 失败：${error.message}`);
    }
    return null;
  } finally {
    window.clearTimeout(timeout);
    if (source === "manual") {
      els.refreshBtn.disabled = false;
    }
    if (revision === state.latestRefresh) {
      scheduleNextPoll();
    }
  }
}

function setupBroadcast() {
  if (!("BroadcastChannel" in window)) return;
  try {
    state.channel = new BroadcastChannel("gpu-console");
    state.channel.addEventListener("message", (event) => {
      if (event.data && event.data.type === "mutated") {
        refreshOverview({ source: "broadcast" });
      }
    });
  } catch {
    state.channel = null;
  }
}

function broadcastMutation() {
  try {
    state.channel?.postMessage({ type: "mutated", at: Date.now() });
  } catch {
    /* channel closed */
  }
}

function refreshProjectionClock() {
  const now = nowMs();
  const sim = state.sim;
  // The forecast remains valid until a running task outlasts a predicted release.
  if (sim && (now < sim.now || Array.from(sim.running.values()).some(task => now >= task.estEnd))) {
    renderAll();
    return;
  }
  updateLiveFields();
  if (prefs.sortKey === "runtime" || prefs.sortKey === "waited") {
    renderTasks(state.overview, { clockOnly: true });
  }
  const previewWait = els.submitPreview.querySelector("time");
  if (previewWait) previewWait.textContent = fmt(Date.parse(previewWait.dateTime) - now);
}

function tick() {
  updatePollCountdown();
  if (document.hidden || !state.overview) return;
  state.tickCount += 1;
  refreshProjectionClock();
  updateSyncAgo();
  if (!inCluster() && prefs.clusterView === "timeline" && state.tickCount % TIMELINE_REFRESH_TICKS === 0) {
    renderTimeline();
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
    els.nameInput.value = "";
    els.gpuInput.value = "1";
    syncQuickPills();
    await refreshOverview({ source: "mutation" });
    broadcastMutation();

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
      const q = state.sim?.queued.get(task.id);
      const exp = state.explanations.get(task.id);
      const etaText =
        q && q.estWait !== null
          ? `队列第 ${q.rank} 位，预计等待约 ${fmt(q.estWait)}（≈ ${formatClockMs(q.estStart)} 在 ${q.node} 启动）。`
          : "";
      showFeedback(
        "warning",
        `HTTP ${status} · 任务 #${task.id}「${task.name}」已受理并排队（QUEUED）`,
        task.job_name ? task.message : `${exp ? exp.headline : QUEUED_REASON} ${etaText}`
      );
      pushEvent(
        "warning",
        "已排队",
        `提交任务 #${task.id}「${task.name}」（${task.gpu_count} 卡）→ 进入 QUEUED${exp ? `（${exp.label}）` : ""}`
      );
    } else {
      showFeedback("success", `任务 #${task.id} 已受理，当前状态为 ${task.status}。`);
    }
  } catch (error) {
    if (error instanceof ApiError && Object.keys(error.fieldErrors).length > 0) {
      applyFieldErrors(error.fieldErrors);
    }
    const detail =
      error.status === 422 ? "任务列表与节点资源未发生变更，请修正红色高亮字段后重试。" : "";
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

function syncDetailActionButtons() {
  const pending = state.pendingTaskIds.has(state.activeDetailTaskId);
  for (const group of [els.detailPrimaryActions, els.detailDebugActions]) {
    for (const button of group.children) button.disabled = pending;
  }
}

async function performTaskAction(task, action, { fromDialog = false } = {}) {
  const actionLabel = action === "complete" ? "完成" : "取消";
  state.pendingTaskIds.add(task.id);
  syncDetailActionButtons();
  if (state.overview) renderTasks(state.overview);

  try {
    const { status, data: updated, headers } = await apiRequest(`/api/tasks/${task.id}/${action}`, { method: "POST" });
    if (state.taskMap.has(updated.id)) {
      state.taskMap.set(updated.id, updated);
      if (state.activeDetailTaskId === updated.id) renderTaskDetailContent(updated);
    }
    await refreshOverview({ source: "mutation" });
    broadcastMutation();
    const previous = headers.get("Task-Previous-Status");
    const startedIds = headers.get("Task-Started-Ids");
    const started = (startedIds || "").split(",").filter(Boolean).map(id => {
      const task = state.taskMap.get(taskIdFromText(id));
      if (task?.node_id) return `${taskLabel(task)} → ${task.node_id}（${task.gpu_count} 卡）`;
      return taskLabel(task) || `#${id}`;
    });
    const backfillSummary = started.length ? `本次自动补位：${started.join("，")}。` : "";
    const isIdempotent = previous === updated.status;
    const title = !previous
      ? `任务 #${updated.id} · ${STATUS_LABELS[updated.status] || updated.status}`
      : isIdempotent
      ? `HTTP ${status} · 任务 #${updated.id} 已处于 ${updated.status}（幂等返回原记录）`
      : `HTTP ${status} · 任务 #${updated.id}「${updated.name}」已${actionLabel}（${updated.status}）`;

    let detail = updated.message || "";
    if (isIdempotent) detail = "此次重试返回原终态记录。";
    else if (previous === "RUNNING") detail = `已释放 ${updated.gpu_count} 张 GPU。`;
    else if (previous === "QUEUED") detail = "任务在排队期间取消。";
    detail += backfillSummary;

    showFeedback("success", title, detail);
    pushEvent(
      "success",
      isIdempotent ? "幂等重试" : actionLabel,
      backfillSummary
        ? `任务 #${updated.id}「${updated.name}」→ ${updated.status}；${backfillSummary}`
        : `任务 #${updated.id}「${updated.name}」→ ${updated.status}`
    );

    if (fromDialog && state.activeDetailTaskId === updated.id && state.taskMap.has(updated.id)) {
      showDetailFeedback("success", `${title}${detail ? ` · ${detail}` : ""}`);
    }
  } catch (error) {
    showFeedback("error", `对任务 #${task.id} 执行${actionLabel}失败 · ${error.message}`);
    pushEvent(
      "error",
      error.status === 409 ? "状态冲突" : error.status === 404 ? "未找到" : "操作失败",
      `对任务 #${task.id} 执行${actionLabel}失败：${error.message}`
    );
    if (fromDialog && state.activeDetailTaskId === task.id) showDetailFeedback("error", error.message);
    await refreshOverview({ source: "mutation" });
  } finally {
    state.pendingTaskIds.delete(task.id);
    syncDetailActionButtons();
    if (state.overview) renderTasks(state.overview);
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

function buildLifecycle(task) {
  const q = state.sim?.queued.get(task.id);
  const r = state.sim?.running.get(task.id);
  const now = nowMs();
  const canceledInQueue = task.status === "CANCELED" && !task.started_at;

  const steps = [
    {
      label: "提交",
      state: "done",
      time: formatTimestamp(task.created_at),
      note: "进入调度",
    },
    {
      label: "排队",
      state: task.status === "QUEUED" ? "current" : "done",
      time: task.status === "QUEUED" ? null : fmt(M.waitedMs(task, now)),
      liveKind: task.status === "QUEUED" ? "waited" : null,
      note: task.status === "QUEUED" ? `第 ${q?.rank ?? "?"} 位` : canceledInQueue ? "期间被取消" : "等待时长",
    },
    {
      label: "运行",
      state: canceledInQueue
        ? "skipped"
        : task.status === "RUNNING"
        ? "current"
        : task.status === "QUEUED"
        ? "pending"
        : "done",
      time: canceledInQueue
        ? "未运行"
        : task.status === "QUEUED"
        ? q && q.estStart !== null
          ? `≈ ${formatClockMs(q.estStart)}`
          : "待定"
        : task.status === "RUNNING"
        ? null
        : fmt(M.runtimeMs(task, now)),
      liveKind: task.status === "RUNNING" ? "runtime" : null,
      note:
        task.status === "QUEUED"
          ? "预计开始"
          : task.status === "RUNNING"
          ? `${task.node_id} · ${formatSlots(task.gpu_ids)}`
          : canceledInQueue
          ? ""
          : "运行时长",
    },
    {
      label: task.status === "CANCELED" ? "取消" : "完成",
      state: task.status === "COMPLETED" || task.status === "CANCELED" ? "done" : "pending",
      time: task.finished_at
        ? formatTimestamp(task.finished_at)
        : r
        ? `≈ ${formatClockMs(r.estEnd)}`
        : q && q.estEnd !== null
        ? `≈ ${formatClockMs(q.estEnd)}`
        : "待定",
      note: task.finished_at ? (task.status === "CANCELED" ? "已取消" : "已完成") : "预计结束",
    },
  ];

  const ol = el("ol", "lifecycle");
  for (const step of steps) {
    const li = el("li", `lifecycle-step is-${step.state}`);
    li.append(el("span", "lifecycle-dot"), el("span", "lifecycle-label", step.label));
    const time = el("span", "lifecycle-time");
    if (step.liveKind) time.append(live(step.liveKind, task.id));
    else time.textContent = step.time ?? "—";
    li.append(time);
    if (step.note) li.append(el("span", "lifecycle-note", step.note));
    ol.append(li);
  }
  return ol;
}

function buildMiniSlots(nodeId, highlight, mode) {
  const node = state.overview?.nodes.find((n) => n.node_id === nodeId);
  const wrap = el("div", "mini-slots");
  if (!node) return wrap;
  const layout = (state.slotLayout && state.slotLayout[nodeId]) || [];
  for (let i = 0; i < node.capacity; i += 1) {
    const cell = el("span", "mini-slot", `GPU ${i}`);
    if (highlight.includes(i)) cell.classList.add(mode === "projected" ? "is-projected" : "is-self");
    else if (layout[i] !== null && layout[i] !== undefined) cell.classList.add("is-busy");
    wrap.append(cell);
  }
  return wrap;
}

function metric(label, valueNode, extraClass = "") {
  const box = el("div", `metric ${extraClass}`.trim());
  box.append(el("span", "metric-label", label));
  const value = el("span", "metric-value");
  if (valueNode instanceof Node) value.append(valueNode);
  else value.textContent = String(valueNode);
  box.append(value);
  return box;
}

function buildInsight(task) {
  const section = el("section", "detail-section detail-insight");
  const sim = state.sim;
  const now = nowMs();

  if (task.status === "QUEUED") {
    const q = sim?.queued.get(task.id);
    const exp = state.explanations.get(task.id);
    const total = (state.overview?.tasks || []).filter((t) => t.status === "QUEUED").length;
    section.append(el("h4", "", "排队原因"));
    if (exp) {
      const card = el("div", `reason-card reason-card-${exp.code}`);
      const head = el("div", "reason-card-head");
      head.append(el("span", `reason-tag reason-${exp.code}`, exp.label), el("span", "", exp.headline));
      const list = el("ul", "reason-list");
      for (const d of exp.details) list.append(el("li", `detail-${d.kind}`, d.text));
      card.append(head, list);
      section.append(card);
    } else {
      section.append(el("p", "panel-caption", QUEUED_REASON));
    }

    section.append(el("h4", "", "预估等待"));
    const grid = el("div", "metric-grid");
    grid.append(
      metric("队列位置", q ? `${q.rank} / ${total}` : "—"),
      metric("预计等待", live("eta-wait", task.id), "is-emphasis"),
      metric("预计启动", live("eta-start", task.id)),
      metric("已等待", live("waited", task.id)),
      metric("预计节点", q?.node ? `${q.node} · ${formatSlots(q.slots)}` : "—"),
      metric("自身预计运行", q ? fmt(q.estimate.ms) : "—")
    );
    section.append(grid);
    if (q?.node) section.append(buildMiniSlots(q.node, q.slots, "projected"));
    const triggerText = q?.triggers.length
      ? `预计在 ${q.node} 使用 ${q.triggers.map((id) => taskLabel(state.taskMap.get(id)) || `#${id}`).join("、")} 释放的 GPU。`
      : q?.impossible
      ? "该任务的 GPU 需求超过任一节点容量，无法估算。"
      : "推演依据：按当前调度策略回放资源释放事件。";
    section.append(el("p", "insight-note", `${triggerText} 运行时长依据：${confidenceLevel().text}。实际结束时间由用户手动决定，估算仅供参考。`));
  } else if (task.status === "RUNNING") {
    const r = sim?.running.get(task.id);
    section.append(el("h4", "", "运行状态"));
    const grid = el("div", "metric-grid");
    grid.append(
      metric("已运行", live("runtime", task.id)),
      metric("预计剩余", live("remaining", task.id), r?.overdue ? "is-warn" : "is-emphasis"),
      metric("预计结束", live("est-end", task.id)),
      metric("占用 GPU", `${task.node_id} · ${formatSlots(task.gpu_ids)}`),
      metric("排队耗时", fmt(M.waitedMs(task, now))),
      metric("估算依据", r ? describeEstimateSource(r.estimate) : "—")
    );
    section.append(grid, liveProgress(task.id, "detail-progress"), buildMiniSlots(task.node_id, task.gpu_ids, "self"));
    const unblocks = Array.from(sim?.queued.values() || []).filter((q) => q.triggers.includes(task.id));
    if (unblocks.length) {
      section.append(
        el(
          "p",
          "insight-note",
          `${unblocks.map((q) => taskLabel(state.taskMap.get(q.taskId))).join("、")} 预计使用本任务释放的 GPU。`
        )
      );
    }
    if (r?.overdue) {
      section.append(el("p", "insight-note is-warn", `运行时间已超过预计的 ${fmt(r.estimate.ms)}，剩余时间按预计时长的 20%（至少 30 秒）估算。`));
    }
  } else {
    const runMs = M.runtimeMs(task, now);
    const waited = M.waitedMs(task, now);
    section.append(el("h4", "", task.status === "COMPLETED" ? "执行结果" : "取消情况"));
    const grid = el("div", "metric-grid");
    grid.append(metric("排队耗时", fmt(waited)), metric("运行时长", runMs !== null ? fmt(runMs) : "未运行"));
    const median = state.runtime?.byGpu[task.gpu_count];
    if (task.status === "COMPLETED" && runMs !== null && median && median.samples > 1) {
      const diff = runMs - median.ms;
      grid.append(
        metric(
          `同规格中位数（${median.samples} 个）`,
          `${fmt(median.ms)}，本任务${diff >= 0 ? "慢" : "快"} ${fmt(Math.abs(diff))}`
        )
      );
    }
    section.append(grid);
    if (task.status === "CANCELED") {
      section.append(
        el("p", "insight-note", task.started_at ? "任务运行期间被取消，占用的 GPU 已释放并触发重新调度。" : "任务在排队期间被取消，从未占用 GPU。")
      );
    }
  }
  return section;
}

function buildHistorySection(task) {
  const section = el("section", "detail-section");
  section.append(el("h4", "", "本会话观测记录"));
  const entries = state.taskHistory.get(task.id) || [];
  if (!entries.length) {
    section.append(el("p", "panel-caption", "本页面打开后尚未观测到该任务的状态变化。"));
    return section;
  }
  const list = el("ol", "history-list");
  for (const entry of entries) {
    const li = el("li", `history-item status-${entry.status}`);
    li.append(el("span", "history-time", entry.time), el("span", "history-text", entry.text));
    list.append(li);
  }
  section.append(list);
  return section;
}

function updateDetailNav() {
  const ids = state.visibleTaskIds;
  const idx = ids.indexOf(state.activeDetailTaskId);
  els.detailPrev.disabled = idx <= 0;
  els.detailNext.disabled = idx === -1 || idx >= ids.length - 1;
  const position = idx >= 0 ? `（列表第 ${idx + 1} / ${ids.length} 个）` : "（不在当前筛选结果中）";
  els.detailPrev.title = `上一个任务（←）${position}`;
  els.detailNext.title = `下一个任务（→）${position}`;
}

function renderTaskDetailContent(task) {
  els.detailTitle.textContent = `任务 #${task.id} · ${task.name}`;
  els.detailLiveTag.textContent = state.detailSyncing ? "同步中…" : "实时跟随";
  els.detailLiveTag.classList.toggle("is-syncing", state.detailSyncing);

  const summary = el("div", "detail-summary");
  summary.append(statusPill(task.status), gpuBadge(task.gpu_count));
  if (task.node_id) summary.append(el("span", "node-pill", task.node_id));

  const fieldsSection = el("section", "detail-section");
  fieldsSection.append(el("h4", "", "原始记录"));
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
  if (task.gpu_ids?.length) fields.push(["节点内 GPU 编号", task.gpu_ids.join(", ")]);

  for (const [label, value] of fields) {
    dl.append(el("dt", "", label), el("dd", "", value));
  }
  fieldsSection.append(dl);

  const simulationDetails = task.job_name ? [] : [buildLifecycle(task), buildInsight(task)];
  els.detailBody.replaceChildren(summary, ...simulationDetails, fieldsSection, buildHistorySection(task));

  const primaryNodes = [];
  if (!task.job_name && task.status === "RUNNING") {
    const btn = el("button", "btn btn-sm btn-complete", "完成任务");
    btn.type = "button";
    btn.disabled = state.pendingTaskIds.has(task.id);
    btn.addEventListener("click", () => performTaskAction(task, "complete", { fromDialog: true }));
    primaryNodes.push(btn);
  }
  if (task.status === "RUNNING" || task.status === "QUEUED") {
    const btn = el("button", "btn btn-sm btn-danger-outline", "取消任务");
    btn.type = "button";
    btn.disabled = state.pendingTaskIds.has(task.id);
    btn.addEventListener("click", () => performTaskAction(task, "cancel", { fromDialog: true }));
    primaryNodes.push(btn);
  }
  els.detailPrimaryActions.replaceChildren(...primaryNodes);
  document.querySelector(".debug-api-panel").hidden = Boolean(task.job_name);

  // Debug API verification actions (allows testing 200 idempotent retry and 409 conflict directly)
  const debugComplete = el("button", "btn btn-sm btn-secondary", "POST /complete");
  debugComplete.type = "button";
  debugComplete.addEventListener("click", () => performTaskAction(task, "complete", { fromDialog: true }));
  const debugCancel = el("button", "btn btn-sm btn-secondary", "POST /cancel");
  debugCancel.type = "button";
  debugCancel.addEventListener("click", () => performTaskAction(task, "cancel", { fromDialog: true }));
  els.detailDebugActions.replaceChildren(debugComplete, debugCancel);

  updateDetailNav();
  for (const row of els.tasksBody.querySelectorAll("tr.is-active")) row.classList.remove("is-active");
  els.tasksBody.querySelector(`tr[data-task-id="${task.id}"]`)?.classList.add("is-active");
}

async function openTaskDetail(taskId) {
  state.activeDetailTaskId = taskId;
  clearDetailFeedback();
  setDetailHash(taskId);

  const cached = state.taskMap.get(taskId);
  state.detailSyncing = true;
  if (cached) {
    renderTaskDetailContent(cached); // instant render from the latest snapshot
  } else {
    els.detailTitle.textContent = `任务 #${taskId}`;
    els.detailBody.replaceChildren(el("p", "panel-caption", "正在从 /api/tasks/{id} 获取最新状态…"));
    els.detailPrimaryActions.replaceChildren();
    els.detailDebugActions.replaceChildren();
  }

  if (!els.detailDialog.open && typeof els.detailDialog.showModal === "function") {
    els.detailDialog.showModal();
  }

  try {
    const { data: task } = await apiRequest(`/api/tasks/${taskId}`, { cache: "no-store" });
    if (state.activeDetailTaskId !== taskId) return;
    state.detailSyncing = false;
    // Prefer the authoritative single-task response, keep the snapshot map consistent.
    if (state.overview && cached && JSON.stringify(cached) !== JSON.stringify(task)) {
      refreshOverview({ source: "poll" });
    }
    renderTaskDetailContent(task);
  } catch (error) {
    if (state.activeDetailTaskId !== taskId) return;
    state.detailSyncing = false;
    if (!cached) els.detailBody.replaceChildren();
    els.detailLiveTag.textContent = "同步失败";
    showDetailFeedback("error", error.message);
    pushEvent("error", "详情查询失败", `GET /api/tasks/${taskId} 失败：${error.message}`);
  }
}

function stepDetail(delta) {
  const ids = state.visibleTaskIds;
  const idx = ids.indexOf(state.activeDetailTaskId);
  const next = ids[idx + delta];
  if (idx !== -1 && next !== undefined) openTaskDetail(next);
}

function setDetailHash(taskId) {
  try {
    const url = taskId === null ? `${location.pathname}${location.search}` : `#task-${taskId}`;
    history.replaceState(null, "", url);
  } catch {
    /* ignore (e.g. sandboxed iframe) */
  }
}

function handleBootHash() {
  if (state.bootHashHandled) return;
  state.bootHashHandled = true;
  const match = /^#task-(\d+)$/.exec(location.hash);
  if (match) openTaskDetail(taskIdFromText(match[1]));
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

function onFilterChange() {
  savePrefs();
  if (state.overview) renderTasks(state.overview);
  else syncFilterControls();
  if (els.detailDialog.open) updateDetailNav();
}

els.statusFilters.addEventListener("click", (event) => {
  const tab = event.target.closest(".filter-tab");
  if (!tab) return;
  prefs.status = tab.dataset.status;
  onFilterChange();
});

els.filterGpu.addEventListener("click", (event) => {
  const chip = event.target.closest(".chip-btn");
  if (!chip) return;
  const gpu = Number(chip.dataset.gpu);
  prefs.gpu = prefs.gpu.includes(gpu) ? prefs.gpu.filter((g) => g !== gpu) : [...prefs.gpu, gpu].sort();
  onFilterChange();
});

els.filterNode.addEventListener("change", () => {
  prefs.node = els.filterNode.value;
  onFilterChange();
});

els.taskSearch.addEventListener("input", () => {
  state.searchQuery = els.taskSearch.value;
  onFilterChange();
});

els.taskSort.addEventListener("change", () => {
  const [key, dir] = els.taskSort.value.split("-");
  if (SORT_LABELS[key]) {
    prefs.sortKey = key;
    prefs.sortDir = dir === "desc" ? "desc" : "asc";
  }
  onFilterChange();
});

els.tasksHead.addEventListener("click", (event) => {
  const btn = event.target.closest(".th-sort");
  if (!btn) return;
  const key = btn.dataset.sort;
  if (prefs.sortKey === key) {
    prefs.sortDir = prefs.sortDir === "asc" ? "desc" : "asc";
  } else {
    prefs.sortKey = key;
    prefs.sortDir = DEFAULT_SORT_DIR[key] || "asc";
  }
  onFilterChange();
});

els.resetFilters.addEventListener("click", resetFilters);

els.tasksBody.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const row = event.target.closest("tr[data-open-detail]");
  if (!row || event.target !== row) return;
  event.preventDefault();
  openTaskDetail(taskIdFromText(row.dataset.openDetail));
});

els.queueList.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const item = event.target.closest("li[data-open-detail]");
  if (!item || event.target !== item) return;
  event.preventDefault();
  openTaskDetail(taskIdFromText(item.dataset.openDetail));
});

// Delegated "open detail" for rows, GPU tiles, queue items, chips and timeline bars.
document.addEventListener("click", (event) => {
  const target = event.target.closest("[data-open-detail]");
  if (!target) return;
  const interactive = event.target.closest("button, a, input, select, label");
  if (interactive && interactive !== target) return;
  openTaskDetail(taskIdFromText(target.dataset.openDetail));
});

// Cross-highlight the same task across tiles, timeline, queue and table.
document.addEventListener("mouseover", (event) => {
  const target = event.target.closest("[data-task-id]");
  const id = target ? target.dataset.taskId : null;
  if (id === state.hoverTaskId) return;
  state.hoverTaskId = id;
  applyHoverLink();
});

els.clusterViewSwitch.addEventListener("click", (event) => {
  const btn = event.target.closest(".segmented-btn");
  if (!btn) return;
  prefs.clusterView = btn.dataset.view;
  savePrefs();
  applyClusterView();
});

els.defaultRuntime.addEventListener("change", () => {
  prefs.defaultRuntimeMs = Number(els.defaultRuntime.value);
  savePrefs();
  renderAll();
});

els.refreshBtn.addEventListener("click", () => refreshOverview({ source: "manual" }));
els.retryRefreshBtn.addEventListener("click", () => refreshOverview({ source: "manual" }));

els.autoPoll.addEventListener("change", () => {
  updateConnectionBadge();
  if (els.autoPoll.checked) {
    state.failures = 0;
    refreshOverview({ source: "manual" });
  } else {
    scheduleNextPoll(); // clears timer and progress
  }
});

els.pollInterval.addEventListener("change", () => {
  prefs.pollMs = Number(els.pollInterval.value);
  savePrefs();
  updateConnectionBadge();
  scheduleNextPoll();
});

document.addEventListener("visibilitychange", () => {
  updateConnectionBadge();
  if (!document.hidden && els.autoPoll.checked) {
    refreshOverview({ source: "focus" });
  } else {
    scheduleNextPoll();
  }
});

window.addEventListener("online", () => {
  pushEvent("info", "网络恢复", "浏览器网络已恢复，立即重新同步");
  refreshOverview({ source: "focus" });
});

window.addEventListener("focus", () => {
  const stale = !state.lastSyncAt || Date.now() - state.lastSyncAt.getTime() > prefs.pollMs;
  if (stale && els.autoPoll.checked) refreshOverview({ source: "focus" });
});

document.addEventListener("keydown", (event) => {
  const tag = event.target.tagName;
  const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || event.target.isContentEditable;
  if (typing || event.ctrlKey || event.metaKey || event.altKey) return;

  if (els.detailDialog.open) {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      stepDetail(-1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      stepDetail(1);
    }
    return;
  }
  if (event.key === "/") {
    event.preventDefault();
    els.taskSearch.focus();
  } else if (event.key === "r" || event.key === "R") {
    refreshOverview({ source: "manual" });
  }
});

els.clearEventsBtn.addEventListener("click", () => {
  state.events = [];
  renderEventLog();
});

els.closeDetailBtn.addEventListener("click", () => els.detailDialog.close());
els.detailPrev.addEventListener("click", () => stepDetail(-1));
els.detailNext.addEventListener("click", () => stepDetail(1));

els.detailDialog.addEventListener("close", () => {
  state.activeDetailTaskId = null;
  setDetailHash(null);
  for (const row of els.tasksBody.querySelectorAll("tr.is-active")) row.classList.remove("is-active");
});

els.detailDialog.addEventListener("click", (event) => {
  if (event.target === els.detailDialog) els.detailDialog.close();
});

els.refreshDetailBtn.addEventListener("click", () => {
  if (state.activeDetailTaskId !== null) openTaskDetail(state.activeDetailTaskId);
});

if ("ResizeObserver" in window) {
  let resizeFrame = null;
  new ResizeObserver(() => {
    if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => {
      resizeFrame = null;
      if (!els.timeline.hidden) renderTimeline();
    });
  }).observe(els.timeline);
}

/* -------------------- Boot -------------------- */
els.pollInterval.value = String(prefs.pollMs);
els.defaultRuntime.value = String(prefs.defaultRuntimeMs);
syncFilterControls();
applyClusterView();
syncQuickPills();
renderSubmitPreview();
setupBroadcast();
window.setInterval(tick, 1000);
refreshOverview({ source: "initial" });
