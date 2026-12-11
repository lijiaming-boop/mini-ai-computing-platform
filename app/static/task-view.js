"use strict";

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

  const sortKey = prefs.sortKey ?? "id";
  const value = `${sortKey}-${prefs.sortDir}`;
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
    custom.textContent = `${SORT_LABELS[sortKey]} ${prefs.sortDir === "asc" ? "↑" : "↓"}（表头排序）`;
  }
  els.taskSort.value = value;

  for (const btn of els.tasksHead.querySelectorAll(".th-sort")) {
    const active = btn.dataset.sort === sortKey;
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

function syncDetailActionButtons() {
  const pending = state.pendingTaskIds.has(state.activeDetailTaskId);
  for (const group of [els.detailPrimaryActions, els.detailDebugActions]) {
    for (const button of group.children) button.disabled = pending;
  }
}

function renderTaskDetailContent(task) {
  els.detailTitle.textContent = `任务 #${task.id} · ${task.name}`;
  els.detailLiveTag.textContent = state.detailRequest ? "同步中…" : "实时跟随";
  els.detailLiveTag.classList.toggle("is-syncing", Boolean(state.detailRequest));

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
  debugComplete.addEventListener("click", () => performTaskAction(task, "complete", { fromDialog: true }));
  const debugCancel = el("button", "btn btn-sm btn-secondary", "POST /cancel");
  debugCancel.type = "button";
  debugCancel.addEventListener("click", () => performTaskAction(task, "cancel", { fromDialog: true }));
  els.detailDebugActions.replaceChildren(debugComplete, debugCancel);
  syncDetailActionButtons();

  updateDetailNav();
  for (const row of els.tasksBody.querySelectorAll("tr.is-active")) row.classList.remove("is-active");
  els.tasksBody.querySelector(`tr[data-task-id="${task.id}"]`)?.classList.add("is-active");
}

function renderDetailPlaceholder(taskId, label, message) {
  els.detailTitle.textContent = `任务 #${taskId}`;
  els.detailLiveTag.textContent = label;
  els.detailLiveTag.classList.toggle("is-syncing", Boolean(state.detailRequest));
  els.detailBody.replaceChildren(el("p", "panel-caption", message));
  els.detailPrimaryActions.replaceChildren();
  els.detailDebugActions.replaceChildren();
  document.querySelector(".debug-api-panel").hidden = true;
  updateDetailNav();
}

function showMissingTask(taskId) {
  state.taskMap.delete(taskId);
  state.detailRequest = null;
  clearDetailFeedback();
  renderDetailPlaceholder(taskId, "任务不存在", `当前任务列表中已无任务 #${taskId}。`);
}

async function openTaskDetail(taskId) {
  state.activeDetailTaskId = taskId;
  clearDetailFeedback();
  setDetailHash(taskId);

  const cached = state.taskMap.get(taskId);
  const request = apiRequest(`/api/tasks/${taskId}`, { cache: "no-store" });
  state.detailRequest = request;
  if (cached) {
    renderTaskDetailContent(cached); // instant render from the latest snapshot
  } else {
    renderDetailPlaceholder(taskId, "同步中…", "正在获取任务的最新状态…");
  }

  if (!els.detailDialog.open && typeof els.detailDialog.showModal === "function") {
    els.detailDialog.showModal();
  }

  let task;
  try {
    task = (await request).data;
  } catch (error) {
    if (state.detailRequest !== request) return;
    if (error.status === 404) {
      showMissingTask(taskId);
      if (cached) refreshOverview({ source: "poll" });
      return;
    }
    state.detailRequest = null;
    if (!cached) els.detailBody.replaceChildren();
    els.detailLiveTag.textContent = "同步失败";
    els.detailLiveTag.classList.remove("is-syncing");
    showDetailFeedback("error", error.message);
    pushEvent("error", "详情查询失败", `GET /api/tasks/${taskId} 失败：${error.message}`);
    return;
  }

  if (state.detailRequest !== request) return;
  state.detailRequest = null;
  const latest = state.taskMap.get(taskId);
  if (latest && latest.status !== cached?.status) {
    renderTaskDetailContent(latest);
    return;
  }
  state.taskMap.set(taskId, task);
  renderTaskDetailContent(task);
  const snapshot = state.overview.tasks.find(item => item.id === taskId);
  if (JSON.stringify(snapshot) !== JSON.stringify(task)) refreshOverview({ source: "poll" });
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

function syncDetailFromHash() {
  if (!state.overview) return;
  const match = /^#task-(\d+)$/.exec(location.hash);
  if (match) {
    const taskId = taskIdFromText(match[1]);
    if (state.activeDetailTaskId !== taskId) openTaskDetail(taskId);
  } else if (els.detailDialog.open) {
    els.detailDialog.close();
  }
}
