// Run with: node --test tests/js
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const M = require(path.join(__dirname, "..", "..", "app", "static", "scheduler-model.js"));

const NOW = Date.parse("2026-01-01T00:10:00+00:00");
const MIN = 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

function task(id, gpu, status, extra = {}) {
  return {
    id,
    name: `T${id}`,
    gpu_count: gpu,
    status,
    node_id: null,
    created_at: iso(NOW - 10 * MIN),
    started_at: null,
    finished_at: null,
    ...extra,
  };
}

function nodesFrom(tasks) {
  const caps = { "node-a": 4, "node-b": 2 };
  return Object.entries(caps).map(([node_id, capacity]) => {
    const used = tasks
      .filter((t) => t.status === "RUNNING" && t.node_id === node_id)
      .reduce((s, t) => s + t.gpu_count, 0);
    return { node_id, capacity, used, free: capacity - used };
  });
}

test("bestFitNode mirrors backend tie-breaking", () => {
  assert.deepEqual(M.bestFitNode({ "node-a": 4, "node-b": 2 }, 2), { node: "node-b", left: 0 });
  assert.deepEqual(M.bestFitNode({ "node-b": 3, "node-a": 3 }, 1), { node: "node-a", left: 2 });
  assert.equal(M.bestFitNode({ "node-a": 1, "node-b": 1 }, 2), null);
});

test("runtime model uses per-GPU median, then overall, then default", () => {
  const tasks = [
    task(1, 1, "COMPLETED", { started_at: iso(NOW - 9 * MIN), finished_at: iso(NOW - 8 * MIN) }),
    task(2, 1, "COMPLETED", { started_at: iso(NOW - 9 * MIN), finished_at: iso(NOW - 6 * MIN) }),
    task(3, 1, "COMPLETED", { started_at: iso(NOW - 9 * MIN), finished_at: iso(NOW - 7 * MIN) }),
    task(4, 2, "CANCELED", { started_at: iso(NOW - 9 * MIN), finished_at: iso(NOW - 1 * MIN) }),
  ];
  const model = M.buildRuntimeModel(tasks, 5 * MIN);
  assert.deepEqual(model.estimate(1), { ms: 2 * MIN, source: "gpu", samples: 3 });
  assert.deepEqual(model.estimate(3), { ms: 2 * MIN, source: "overall", samples: 3 });
  assert.deepEqual(M.buildRuntimeModel([], 5 * MIN).estimate(2), { ms: 5 * MIN, source: "default", samples: 0 });
});

test("README scenario: C waits for A and lands on node-a", () => {
  const tasks = [
    task(1, 4, "RUNNING", { node_id: "node-a", started_at: iso(NOW - 1 * MIN) }),
    task(2, 2, "RUNNING", { node_id: "node-b", started_at: iso(NOW - 0.5 * MIN) }),
    task(3, 1, "QUEUED"),
  ];
  const runtime = M.buildRuntimeModel(tasks, 5 * MIN);
  const sim = M.simulateSchedule({ tasks, nodes: nodesFrom(tasks), now: NOW, runtime });

  const c = sim.queued.get(3);
  assert.equal(c.rank, 1);
  assert.equal(c.node, "node-a");
  assert.equal(c.estWait, 4 * MIN);
  assert.deepEqual(c.triggers, [1]);
  assert.equal(sim.running.get(1).remaining, 4 * MIN);
  assert.equal(sim.running.get(2).remaining, 4.5 * MIN);
});

test("overdue running task gets a bounded extra estimate", () => {
  const tasks = [task(1, 4, "RUNNING", { node_id: "node-a", started_at: iso(NOW - 9 * MIN) })];
  const sim = M.simulateSchedule({
    tasks,
    nodes: nodesFrom(tasks),
    now: NOW,
    runtime: M.buildRuntimeModel(tasks, 5 * MIN),
  });
  const r = sim.running.get(1);
  assert.equal(r.overdue, true);
  assert.equal(r.remaining, 1 * MIN);
});

test("backfill: a later small task can start before an earlier large one", () => {
  const tasks = [
    task(1, 3, "RUNNING", { node_id: "node-a", started_at: iso(NOW - 4 * MIN) }), // ends +1m
    task(2, 2, "RUNNING", { node_id: "node-b", started_at: iso(NOW - 1 * MIN) }), // ends +4m
    task(3, 4, "QUEUED"),
    task(4, 1, "QUEUED"),
  ];
  // node-a has 1 free, so the 1-card task would already be running in a real snapshot.
  // Make node-a full instead with a 1-card task that ends late.
  tasks.push(task(5, 1, "RUNNING", { node_id: "node-a", started_at: iso(NOW - 0 * MIN) })); // ends +5m
  const sim = M.simulateSchedule({
    tasks,
    nodes: nodesFrom(tasks),
    now: NOW,
    runtime: M.buildRuntimeModel(tasks, 5 * MIN),
  });
  assert.equal(sim.queued.get(4).estWait, 1 * MIN); // takes a slot freed by #1
  assert.equal(sim.queued.get(3).estWait, 6 * MIN); // needs all of node-a: #5 ends +5m, #4 ends +6m
  assert.equal(sim.queued.get(3).node, "node-a");
});

test("hypothetical extra task predicts the submit preview wait", () => {
  const tasks = [task(1, 4, "RUNNING", { node_id: "node-a", started_at: iso(NOW - 2 * MIN) })];
  const sim = M.simulateSchedule({
    tasks,
    nodes: nodesFrom(tasks),
    now: NOW,
    runtime: M.buildRuntimeModel(tasks, 5 * MIN),
    extraTasks: [{ id: Number.MAX_SAFE_INTEGER, gpu_count: 3, status: "QUEUED" }],
  });
  assert.equal(sim.queued.get(Number.MAX_SAFE_INTEGER).estWait, 3 * MIN);
});

test("sticky slots keep surviving tasks in place", () => {
  const nodes = [{ node_id: "node-a", capacity: 4, used: 0, free: 4 }];
  const before = [
    task(1, 2, "RUNNING", { node_id: "node-a" }),
    task(2, 1, "RUNNING", { node_id: "node-a" }),
  ];
  const layout1 = M.assignStickySlots(null, nodes, before);
  assert.deepEqual(layout1["node-a"], [1, 1, 2, null]);
  const after = [task(2, 1, "RUNNING", { node_id: "node-a" }), task(3, 2, "RUNNING", { node_id: "node-a" })];
  assert.deepEqual(M.assignStickySlots(layout1, nodes, after)["node-a"], [3, 3, 2, null]);
});

test("queue explanation distinguishes fragmentation from shortage", () => {
  const tasks = [
    task(1, 3, "RUNNING", { node_id: "node-a" }),
    task(2, 1, "RUNNING", { node_id: "node-b" }),
    task(3, 2, "QUEUED"),
    task(4, 1, "QUEUED"),
  ];
  const nodes = nodesFrom(tasks);
  const frag = M.explainQueued(tasks[2], nodes, tasks);
  assert.equal(frag.code, "FRAGMENTED");
  assert.equal(frag.closest.node.node_id, "node-a");
  assert.ok(frag.details.some((d) => d.kind === "head"));
  assert.ok(frag.details.some((d) => d.kind === "backfill"));

  const full = [task(1, 4, "RUNNING", { node_id: "node-a" }), task(2, 2, "RUNNING", { node_id: "node-b" }), task(3, 3, "QUEUED")];
  assert.equal(M.explainQueued(full[2], nodesFrom(full), full).code, "INSUFFICIENT");
});

test("filterAndSortTasks combines filters and keeps empty sort keys last", () => {
  const tasks = [
    task(1, 4, "RUNNING", { node_id: "node-a", started_at: iso(NOW - 3 * MIN) }),
    task(2, 2, "QUEUED"),
    task(3, 1, "COMPLETED", { started_at: iso(NOW - 5 * MIN), finished_at: iso(NOW - 4 * MIN) }),
    task(4, 2, "RUNNING", { node_id: "node-b", started_at: iso(NOW - 2 * MIN) }),
  ];
  const ctx = { now: NOW, sim: null };
  const ids = (list) => list.map((t) => t.id);

  assert.deepEqual(ids(M.filterAndSortTasks(tasks, { gpu: [2] }, ctx)), [2, 4]);
  assert.deepEqual(ids(M.filterAndSortTasks(tasks, { node: "NONE" }, ctx)), [2, 3]);
  assert.deepEqual(ids(M.filterAndSortTasks(tasks, { node: "node-b" }, ctx)), [4]);
  assert.deepEqual(ids(M.filterAndSortTasks(tasks, { sortKey: "runtime", sortDir: "desc" }, ctx)), [1, 4, 3, 2]);
  assert.deepEqual(ids(M.filterAndSortTasks(tasks, { sortKey: "gpu", sortDir: "asc" }, ctx)), [3, 2, 4, 1]);
  assert.deepEqual(ids(M.filterAndSortTasks(tasks, { query: "node-a" }, ctx)), [1]);
});

test("formatDuration produces compact Chinese durations", () => {
  assert.equal(M.formatDuration(42 * 1000), "42 秒");
  assert.equal(M.formatDuration(3 * MIN + 20 * 1000), "3 分 20 秒");
  assert.equal(M.formatDuration(25 * MIN), "25 分钟");
  assert.equal(M.formatDuration(65 * MIN), "1 小时 5 分");
  assert.equal(M.formatDuration(null), "—");
});
