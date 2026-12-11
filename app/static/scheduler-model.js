/*
 * Front-end scheduling model (pure functions, no DOM).
 *
 * The backend only exposes task/node snapshots and never tells the browser how
 * long a task will run (tasks are finished manually). Everything here is a
 * client-side estimate derived from the snapshot:
 *   - runtime model: median runtime of COMPLETED tasks, per GPU count
 *   - event-driven replay of the configured scheduling policy to predict when each
 *     queued task starts, on which node and on which GPU slots
 *   - structured explanation of why a queued task cannot be placed right now
 *   - task list filtering / sorting
 *
 * Loaded in the browser as window.SchedModel, and in Node via require() for tests.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.SchedModel = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const MIN_RUNTIME_MS = 1000;
  const OVERDUE_EXTRA_RATIO = 0.2;
  const OVERDUE_EXTRA_MIN_MS = 30 * 1000;
  const STATUS_ORDER = { RUNNING: 0, QUEUED: 1, FINISHING: 2, CANCELING: 3, COMPLETED: 4, FAILED: 5, CANCELED: 6 };

  function toMs(iso) {
    if (!iso) return null;
    const parsed = Date.parse(iso);
    return Number.isNaN(parsed) ? null : parsed;
  }

  function median(values) {
    if (!values.length) return null;
    const sorted = values.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  function sum(values) {
    return values.reduce((acc, v) => acc + v, 0);
  }

  function compareTaskIds(a, b) {
    return Number(BigInt(a.id) - BigInt(b.id));
  }

  /** Mirror of app/scheduler.py best_fit for a single task: min (leftover, node_id). */
  function bestFitNode(freeByNode, count) {
    let best = null;
    for (const [node, slots] of Object.entries(freeByNode)) {
      if (slots < count) continue;
      const left = slots - count;
      if (best === null || left < best.left || (left === best.left && node < best.node)) {
        best = { node, left };
      }
    }
    return best;
  }

  /** Median runtime of completed tasks, grouped by GPU count, with fallbacks. */
  function buildRuntimeModel(tasks, defaultMs) {
    const groups = new Map();
    const all = [];
    for (const task of tasks) {
      if (task.status !== "COMPLETED") continue;
      const start = toMs(task.started_at);
      const end = toMs(task.finished_at);
      if (start === null || end === null || end < start) continue;
      const duration = end - start;
      all.push(duration);
      if (!groups.has(task.gpu_count)) groups.set(task.gpu_count, []);
      groups.get(task.gpu_count).push(duration);
    }

    const byGpu = {};
    for (const [gpu, list] of groups) {
      byGpu[gpu] = { ms: Math.max(median(list), MIN_RUNTIME_MS), samples: list.length };
    }
    const overall = all.length
      ? { ms: Math.max(median(all), MIN_RUNTIME_MS), samples: all.length }
      : null;

    return {
      defaultMs,
      byGpu,
      overall,
      estimate(gpuCount) {
        if (byGpu[gpuCount]) {
          return { ms: byGpu[gpuCount].ms, source: "gpu", samples: byGpu[gpuCount].samples };
        }
        if (overall) {
          return { ms: overall.ms, source: "overall", samples: overall.samples };
        }
        return { ms: defaultMs, source: "default", samples: 0 };
      },
    };
  }

  /**
   * Keep each running task on the GPU slot indices it had in the previous
   * snapshot when the server does not supply slot IDs.
   */
  function assignStickySlots(prevLayout, nodes, tasks) {
    const layout = {};
    for (const node of nodes) {
      const running = tasks
        .filter((t) => t.status === "RUNNING" && t.node_id === node.node_id)
        .sort(compareTaskIds);
      const byId = new Map(running.map((t) => [t.id, t]));
      const prev = (prevLayout && prevLayout[node.node_id]) || [];
      const slots = new Array(node.capacity).fill(null);
      const placed = new Map();

      for (const task of running) {
        if (!task.gpu_ids?.length) continue;
        for (const id of task.gpu_ids) slots[id] = task.id;
        placed.set(task.id, task.gpu_ids.length);
      }
      for (let i = 0; i < node.capacity; i += 1) {
        const id = prev[i];
        const task = id === null || id === undefined ? null : byId.get(id);
        if (slots[i] !== null || !task || task.gpu_ids?.length) continue;
        const count = placed.get(id) || 0;
        if (count < task.gpu_count) {
          slots[i] = id;
          placed.set(id, count + 1);
        }
      }
      for (const task of running) {
        let count = placed.get(task.id) || 0;
        for (let i = 0; i < node.capacity && count < task.gpu_count; i += 1) {
          if (slots[i] === null) {
            slots[i] = task.id;
            count += 1;
          }
        }
        placed.set(task.id, count);
      }
      layout[node.node_id] = slots;
    }
    return layout;
  }

  function chooseGpuSlots(available, count) {
    const runs = [];
    for (const id of available) {
      if (runs.at(-1)?.at(-1) !== id - 1) runs.push([]);
      runs.at(-1).push(id);
    }
    const result = [];
    while (result.length < count) {
      const needed = count - result.length;
      const fit = runs.reduce((best, run) => (
        run.length >= needed && (!best || run.length < best.length) ? run : best
      ), null);
      if (fit) {
        result.push(...fit.slice(0, needed));
        break;
      }
      const longest = runs.reduce((best, run) => run.length > best.length ? run : best);
      result.push(...longest);
      runs.splice(runs.indexOf(longest), 1);
    }
    return result.sort((a, b) => a - b);
  }

  /** Replay the queue at each projected GPU release using the configured policy. */
  function simulateSchedule({ tasks, nodes, now, runtime, slotLayout = null, extraTasks = [], policy = "greedy_backfill" }) {
    const nodeState = new Map();
    for (const node of nodes) {
      nodeState.set(node.node_id, {
        capacity: node.capacity,
        slots: Array.from({ length: node.capacity }, () => ({ busyUntil: -Infinity, taskId: null })),
      });
    }

    const running = new Map();
    const queued = new Map();
    const segments = [];

    const runningTasks = tasks
      .filter((t) => t.status === "RUNNING")
      .sort(compareTaskIds);

    for (const task of runningTasks) {
      const ns = nodeState.get(task.node_id);
      if (!ns) continue;
      const estimate = runtime.estimate(task.gpu_count);
      const start = toMs(task.started_at) ?? now;
      const elapsed = Math.max(0, now - start);
      let remaining = estimate.ms - elapsed;
      let overdue = false;
      if (remaining <= 0) {
        overdue = true;
        remaining = Math.max(OVERDUE_EXTRA_MIN_MS, estimate.ms * OVERDUE_EXTRA_RATIO);
      }
      const end = now + remaining;

      let slotIdx = [];
      const hinted = slotLayout && slotLayout[task.node_id];
      if (hinted) {
        hinted.forEach((id, idx) => {
          if (id === task.id && ns.slots[idx] && ns.slots[idx].taskId === null) slotIdx.push(idx);
        });
      }
      if (slotIdx.length !== task.gpu_count) {
        slotIdx = [];
        for (let i = 0; i < ns.slots.length && slotIdx.length < task.gpu_count; i += 1) {
          if (ns.slots[i].taskId === null) slotIdx.push(i);
        }
      }
      for (const i of slotIdx) {
        ns.slots[i] = { busyUntil: end, taskId: task.id };
        segments.push({ taskId: task.id, node: task.node_id, slot: i, start: now, end, kind: "running", overdue });
      }
      running.set(task.id, {
        taskId: task.id,
        node: task.node_id,
        slots: slotIdx,
        start,
        elapsed,
        remaining,
        estEnd: end,
        overdue,
        estimate,
        progress: Math.min(1, elapsed / (elapsed + remaining)),
      });
    }

    const queue = tasks
      .filter((t) => t.status === "QUEUED")
      .concat(extraTasks)
      .sort(compareTaskIds);
    const maxCapacity = nodes.reduce((m, n) => Math.max(m, n.capacity), 0);

    queue.forEach((task, idx) => {
      queued.set(task.id, {
        taskId: task.id,
        rank: idx + 1,
        ahead: idx,
        estStart: null,
        estWait: null,
        estEnd: null,
        node: null,
        slots: [],
        triggers: [],
        estimate: runtime.estimate(task.gpu_count),
        impossible: task.gpu_count > maxCapacity,
      });
    });

    let pending = queue.filter((t) => !queued.get(t.id).impossible);
    let t = now;
    let triggers = [];
    let guard = 0;
    const reservationTargets = nodes.slice().sort((a, b) =>
      a.capacity - b.capacity || (a.node_id < b.node_id ? -1 : 1)
    );

    while (pending.length && guard < 10000) {
      guard += 1;
      const available = {};
      for (const [id, ns] of nodeState) {
        available[id] = ns.slots.flatMap((slot, index) => slot.busyUntil <= t ? [index] : []);
      }

      const still = [];
      let reserved = false;
      for (const [index, task] of pending.entries()) {
        const free = Object.fromEntries(Object.entries(available).map(([id, slots]) => [id, slots.length]));
        const fit = bestFitNode(free, task.gpu_count);
        if (!fit) {
          if (policy === "fifo") {
            still.push(...pending.slice(index));
            break;
          }
          still.push(task);
          if (policy === "fair_backfill" && !reserved) {
            const target = reservationTargets.find((node) => node.capacity >= task.gpu_count);
            available[target.node_id] = available[target.node_id].filter((id) => id >= task.gpu_count);
            reserved = true;
          }
          continue;
        }
        const info = queued.get(task.id);
        const end = t + info.estimate.ms;
        const ns = nodeState.get(fit.node);
        const slotIdx = chooseGpuSlots(available[fit.node], task.gpu_count);
        available[fit.node] = available[fit.node].filter((id) => !slotIdx.includes(id));
        for (const id of slotIdx) ns.slots[id] = { busyUntil: end, taskId: task.id };
        Object.assign(info, {
          estStart: t,
          estWait: t - now,
          estEnd: end,
          node: fit.node,
          slots: slotIdx,
          triggers: triggers.slice(),
        });
        for (const i of slotIdx) {
          segments.push({ taskId: task.id, node: fit.node, slot: i, start: t, end, kind: "projected", overdue: false });
        }
      }
      pending = still;
      if (!pending.length) break;

      let next = Infinity;
      for (const ns of nodeState.values()) {
        for (const s of ns.slots) {
          if (s.busyUntil > t && s.busyUntil < next) next = s.busyUntil;
        }
      }
      if (!Number.isFinite(next)) break;
      const ending = new Set();
      for (const ns of nodeState.values()) {
        for (const s of ns.slots) {
          if (s.busyUntil === next && s.taskId !== null) ending.add(s.taskId);
        }
      }
      triggers = Array.from(ending);
      t = next;
    }

    const horizon = segments.reduce((m, s) => Math.max(m, s.end), now);
    return { now, running, queued, segments, horizon };
  }

  /** Structured explanation of why a QUEUED task is still waiting. */
  function explainQueued(task, nodes, tasks, policy = "greedy_backfill") {
    const need = task.gpu_count;
    const totalFree = sum(nodes.map((n) => n.free));
    const maxFree = nodes.reduce((m, n) => Math.max(m, n.free), 0);
    const maxCapacity = nodes.reduce((m, n) => Math.max(m, n.capacity), 0);
    const queued = tasks.filter((t) => t.status === "QUEUED");
    const ahead = queued.filter((t) => compareTaskIds(t, task) < 0);
    const behindSmaller = queued.filter((t) => compareTaskIds(t, task) > 0 && t.gpu_count < need);

    let code;
    let label;
    let headline;
    if (need > maxCapacity) {
      code = "EXCEEDS_CAPACITY";
      label = "超出容量";
      headline = `申请 ${need} 卡超过任一节点的总容量（最大 ${maxCapacity} 卡），无法被调度。`;
    } else if (maxFree >= need && ahead.length && policy !== "greedy_backfill") {
      code = "RESERVED";
      label = "队列策略";
      headline = policy === "fifo" ? "严格 FIFO 优先等待队首启动。" : "空闲 GPU 中有为前序任务保留的卡。";
    } else if (totalFree >= need && maxFree < need) {
      code = "FRAGMENTED";
      label = "资源碎片";
      headline =
        `资源碎片化：集群共空闲 ${totalFree} 卡，但分散在多个节点（` +
        nodes.map((n) => `${n.node_id} 空 ${n.free}`).join(" / ") +
        `），单个任务不能跨节点拆分。`;
    } else {
      code = "INSUFFICIENT";
      label = "资源不足";
      headline = `资源不足：需要 ${need} 卡，最大单节点仅空闲 ${maxFree} 卡（集群总空闲 ${totalFree} 卡）。`;
    }

    const candidates = nodes
      .filter((n) => n.capacity >= need)
      .map((n) => ({
        node: n,
        deficit: Math.max(0, need - n.free),
        running: tasks
          .filter((t) => t.status === "RUNNING" && t.node_id === n.node_id)
          .sort(compareTaskIds),
      }))
      .sort((a, b) => a.deficit - b.deficit || (a.node.node_id < b.node.node_id ? -1 : 1));
    const closest = candidates[0] || null;

    const details = [];
    if (closest) {
      const occupants = closest.running.length
        ? `，占用中：${closest.running.map((t) => `#${t.id}「${t.name}」${t.gpu_count} 卡`).join("、")}`
        : "";
      details.push({
        kind: "node",
        text: `节点 ${closest.node.node_id}：容量 ${closest.node.capacity}、空闲 ${closest.node.free} 卡${occupants}。`,
      });
    }
    if (ahead.length) {
      details.push({
        kind: "ahead",
        text: `前方还有 ${ahead.length} 个排队任务（共需 ${sum(ahead.map((t) => t.gpu_count))} 卡）。资源释放时调度器按入队 ID 顺序先尝试它们。`,
      });
    } else {
      details.push({
        kind: "head",
        text: `已位于队首：下次资源释放后，只要某个节点空闲达到 ${need} 卡就会最先调度。`,
      });
    }
    if (behindSmaller.length && policy !== "fifo") {
      details.push({
        kind: "backfill",
        text: policy === "fair_backfill"
          ? `后方有 ${behindSmaller.length} 个更小的任务，可使用未被保留的空闲 GPU。`
          : `后方有 ${behindSmaller.length} 个更小的任务，贪心回填可能推迟本任务。`,
      });
    }

    return { code, label, headline, details, closest, aheadCount: ahead.length };
  }

  function formatDuration(ms) {
    if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
    const totalSec = Math.max(0, Math.round(ms / 1000));
    if (totalSec < 60) return `${totalSec} 秒`;
    const min = Math.floor(totalSec / 60);
    const sec = totalSec % 60;
    if (min < 60) return sec && min < 10 ? `${min} 分 ${sec} 秒` : `${min} 分钟`;
    const hour = Math.floor(min / 60);
    const restMin = min % 60;
    if (hour < 24) return restMin ? `${hour} 小时 ${restMin} 分` : `${hour} 小时`;
    const day = Math.floor(hour / 24);
    const restHour = hour % 24;
    return restHour ? `${day} 天 ${restHour} 小时` : `${day} 天`;
  }

  /** Time spent waiting in the queue (live for QUEUED tasks). */
  function waitedMs(task, now) {
    const created = toMs(task.created_at);
    if (created === null) return null;
    const started = toMs(task.started_at);
    if (started !== null) return Math.max(0, started - created);
    if (task.status === "QUEUED") return Math.max(0, now - created);
    const finished = toMs(task.finished_at);
    return finished !== null ? Math.max(0, finished - created) : null;
  }

  /** Elapsed time since startup while running or awaiting cancellation confirmation. */
  function runtimeMs(task, now) {
    const started = toMs(task.started_at);
    if (started === null) return null;
    if (task.status === "RUNNING" || task.status === "CANCELING") return Math.max(0, now - started);
    const finished = toMs(task.finished_at);
    return finished !== null ? Math.max(0, finished - started) : null;
  }

  const SORT_GETTERS = {
    name: (t) => t.name,
    gpu: (t) => t.gpu_count,
    status: (t) => STATUS_ORDER[t.status] ?? 9,
    created: (t) => toMs(t.created_at),
    waited: (t, ctx) => waitedMs(t, ctx.now),
    runtime: (t, ctx) => runtimeMs(t, ctx.now),
    eta: (t, ctx) => {
      if (t.status === "QUEUED") {
        const info = ctx.sim && ctx.sim.queued.get(t.id);
        return info && info.estWait !== null ? info.estWait : null;
      }
      return null;
    },
  };

  function matchesQuery(task, query) {
    if (!query) return true;
    return (
      String(task.id).includes(query) ||
      `#${task.id}`.includes(query) ||
      task.name.toLowerCase().includes(query) ||
      (task.node_id && task.node_id.toLowerCase().includes(query)) ||
      task.status.toLowerCase().includes(query)
    );
  }

  function filterAndSortTasks(tasks, options, ctx) {
    const {
      status = "ALL",
      node = "ALL",
      gpu = [],
      query = "",
      sortKey = "id",
      sortDir = "asc",
    } = options;
    const q = query.trim().toLowerCase();
    const gpuSet = new Set(gpu.map(Number));

    const visible = tasks.filter((task) => {
      if (status !== "ALL" && task.status !== status) return false;
      if (node === "NONE" && task.node_id) return false;
      if (node !== "ALL" && node !== "NONE" && task.node_id !== node) return false;
      if (gpuSet.size && !gpuSet.has(task.gpu_count)) return false;
      return matchesQuery(task, q);
    });

    const getter = SORT_GETTERS[sortKey];
    const dir = sortDir === "desc" ? -1 : 1;
    if (!getter) return visible.sort((a, b) => compareTaskIds(a, b) * dir);
    const keyed = visible.map((task) => ({ task, key: getter(task, ctx) }));
    keyed.sort((a, b) => {
      const aNull = a.key === null || a.key === undefined;
      const bNull = b.key === null || b.key === undefined;
      if (aNull || bNull) {
        if (aNull && bNull) return compareTaskIds(a.task, b.task);
        return aNull ? 1 : -1; // empty values always last
      }
      let cmp;
      if (typeof a.key === "string") cmp = a.key.localeCompare(b.key, "zh-CN");
      else cmp = a.key - b.key;
      return cmp !== 0 ? cmp * dir : compareTaskIds(a.task, b.task);
    });
    return keyed.map((k) => k.task);
  }

  return {
    STATUS_ORDER,
    compareTaskIds,
    toMs,
    median,
    bestFitNode,
    buildRuntimeModel,
    assignStickySlots,
    simulateSchedule,
    explainQueued,
    formatDuration,
    waitedMs,
    runtimeMs,
    filterAndSortTasks,
  };
});
