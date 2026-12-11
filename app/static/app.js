"use strict";

/* ==========================================================================
 * GPU 调度控制台前端
 * - 数据源：GET /api/overview（任务 + 节点快照），GET /api/tasks/{id}，任务操作 /complete 和 /cancel
 * - 排队原因 / 预估等待：在模拟模式按当前调度策略推演
 * - 实时刷新：可调间隔轮询 + 失败指数退避 + 请求超时 + 页面隐藏暂停
 *             + 快照指纹去重渲染 + 每秒本地计时 + 跨标签页广播
 * ========================================================================== */

const QUEUED_REASON = "已排队，暂无单个节点有足够的空闲 GPU。";

class ApiError extends Error {
  constructor(message, { status = 0, fieldErrors = {}, rawDetail = "" } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.fieldErrors = fieldErrors;
    this.rawDetail = rawDetail;
  }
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

  let body;
  try {
    body = await response.json();
  } catch {
    if (response.ok) {
      const message = context.isCreate
        ? "未收到完整的任务记录，可在当前页面用原参数重试。"
        : "响应数据不完整，请重新同步。";
      throw new ApiError(message, { status: response.status });
    }
  }

  if (response.ok) {
    if (context.isCreate && !Number.isSafeInteger(body?.id) &&
        !(typeof body?.id === "string" && /^[1-9]\d*$/.test(body.id))) {
      throw new ApiError("未收到完整的任务记录，可在当前页面用原参数重试。");
    }
    return { status: response.status, data: body, headers: response.headers };
  }

  const fieldErrors = {};
  let detailMessage = "";

  if (Array.isArray(body?.detail)) {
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
  } else if (typeof body?.detail === "string" && body.detail.trim()) {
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

function diffSnapshots(prevOverview, nextOverview, { logExternal = false } = {}) {
  const promoted = [];
  const added = [];
  const prevMap = new Map(prevOverview?.tasks.map((t) => [t.id, t]));
  for (const nextTask of nextOverview.tasks) {
    const prevTask = prevMap.get(nextTask.id);
    if (!prevTask) {
      if (prevOverview) added.push(nextTask);
      recordTaskHistory(
        nextTask.id,
        nextTask.status,
        `首次观测：${nextTask.status}${nextTask.node_id ? ` @ ${nextTask.node_id}` : ""}`
      );
      if (prevOverview && logExternal) {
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
  return { promoted, added };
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
    const { data: nextOverview, headers, status } = await apiRequest("/api/overview", {
      signal: controller.signal,
      cache: "no-store",
    });
    if (revision !== state.latestRefresh) return;
    if (!Array.isArray(nextOverview?.tasks) || !Array.isArray(nextOverview.nodes)) {
      throw new ApiError("总览缺少任务或节点列表，请重新同步。", { status });
    }
    updateClockSkew(headers);

    const wasOffline = state.connected === false;
    const isInitial = state.overview === null;
    const prevOverview = state.overview;
    const signature = JSON.stringify(nextOverview);
    const changed = signature !== state.signature;

    const detailId = state.activeDetailTaskId;
    if (state.taskMap.has(detailId) && !nextOverview.tasks.some(task => task.id === detailId)) {
      showMissingTask(detailId);
    }
    state.overview = nextOverview;
    prefs.sortKey ??= inCluster() ? "created" : "id";
    recordUtilHistory(nextOverview);

    if (changed) {
      state.taskMap = new Map(nextOverview.tasks.map((t) => [t.id, t]));
      const diff = diffSnapshots(prevOverview, nextOverview, {
        logExternal: source === "poll" || source === "broadcast" || source === "focus",
      });
      markHighlighted([...diff.promoted.map((t) => t.id), ...diff.added.map((t) => t.id)]);
      updateSlotLayout(nextOverview, { flashChanges: !isInitial });
      state.explanations = new Map(
        (inCluster() ? [] : nextOverview.tasks)
          .filter((t) => t.status === "QUEUED")
          .map((t) => [t.id, M.explainQueued(t, nextOverview.nodes, nextOverview.tasks, nextOverview.scheduling_policy)])
      );
      renderAll();
    } else {
      refreshProjectionClock();
      renderSparkline();
    }
    state.signature = signature;
    state.connected = true;
    state.failures = 0;
    state.lastSyncAt = new Date();
    clearReadError();
    updateDocumentTitle();
    updateConnectionBadge();

    if (isInitial) {
      const runningCount = nextOverview.tasks.filter((t) => t.status === "RUNNING").length;
      const queuedCount = nextOverview.tasks.filter((t) => t.status === "QUEUED").length;
      pushEvent(
        "info",
        "已同步",
        `已连接后端服务：共 ${nextOverview.tasks.length} 条任务（${runningCount} 运行 / ${queuedCount} 排队）`
      );
      syncDetailFromHash();
    } else if (wasOffline) {
      pushEvent(
        "success",
        "连接恢复",
        `后端服务连接已恢复，已重新加载 ${nextOverview.tasks.length} 条持久化任务记录`
      );
    }
  } catch (error) {
    if (revision !== state.latestRefresh) return;
    const wasOnline = state.connected !== false;
    state.connected = false;
    state.failures += 1;
    updateConnectionBadge();
    updateDocumentTitle();

    const retryIn = els.autoPoll.checked ? ` 将在 ${Math.round(currentPollDelay() / 1000)} 秒后自动重试。` : "";
    const title = error.status === 0 ? "后端服务不可达" : "集群总览读取失败";
    showReadError(error.status >= 400 ? `${title} (HTTP ${error.status})` : title, `${error.message}${retryIn}`);
    if (wasOnline) {
      pushEvent("error", "连接异常", `读取 /api/overview 失败：${error.message}`);
    }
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
  const draftUnchanged = () => els.nameInput.value === rawName && els.gpuInput.value === rawGpu;
  const parsedGpu = parseGpuInputForPayload(rawGpu);

  const payload = { name: rawName };
  if (parsedGpu.present) {
    payload.gpu_count = parsedGpu.value;
  }

  state.submitting = true;
  els.submitBtn.disabled = true;
  els.submitBtn.textContent = "提交中…";

  const body = JSON.stringify(payload);
  try {
    if (!state.pendingSubmissions.has(body)) {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      const key = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
      state.pendingSubmissions.set(body, key);
    }
    const { status, data: task } = await apiRequest(
      "/api/tasks",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": state.pendingSubmissions.get(body) },
        body,
      },
      { rawGpu, isCreate: true }
    );

    state.pendingSubmissions.delete(body);
    markHighlighted([task.id]);
    if (draftUnchanged()) {
      els.nameInput.value = "";
      els.gpuInput.value = "1";
      syncQuickPills();
    }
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
          ? `队列第 ${q.rank} 位，预计等待约 ${fmt(q.estStart - nowMs())}（≈ ${formatClockMs(q.estStart)} 在 ${q.node} 启动）。`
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
    if (error.status === 409 || error.status === 422) state.pendingSubmissions.delete(body);
    if (draftUnchanged() && error instanceof ApiError && Object.keys(error.fieldErrors).length > 0) {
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
  if (els.detailDialog.open) return;
  if (location.hash === `#task-${state.activeDetailTaskId}`) setDetailHash(null);
  state.activeDetailTaskId = null;
  state.detailRequest = null;
  for (const row of els.tasksBody.querySelectorAll("tr.is-active")) row.classList.remove("is-active");
});

window.addEventListener("hashchange", syncDetailFromHash);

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
