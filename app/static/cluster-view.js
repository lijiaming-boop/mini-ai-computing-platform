"use strict";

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
