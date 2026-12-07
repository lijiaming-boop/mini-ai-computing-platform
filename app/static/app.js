const form = document.querySelector("#submit-task");
const feedback = document.querySelector("#feedback");
const readError = document.querySelector("#read-error");
const queuedReason = "已排队，暂无单个节点有足够的空闲 GPU。";
let latestRefresh = 0;

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

async function request(path, options) {
  let response;
  try {
    response = await fetch(path, options);
  } catch {
    throw new Error("无法连接服务，请检查连接并刷新总览。");
  }
  if (response.ok) return response.json();

  const body = await response.json().catch(() => ({}));
  const detail = Array.isArray(body.detail)
    ? body.detail.map(error => {
        const field = error.loc.at(-1);
        if (field === "gpu_count") return "GPU 数量必须是 1–4 之间的整数。";
        if (field === "name") return "任务名称不能为空，且必须是文本。";
        return error.msg;
      }).join(" ")
    : body.detail;
  throw new Error(`HTTP ${response.status} · ${detail || response.statusText}`);
}

function nodeCard(node) {
  const card = document.createElement("article");
  card.append(element("h3", node.node_id), element("p", `空闲 ${node.free} / ${node.capacity} GPU`));
  const meter = document.createElement("meter");
  meter.max = node.capacity;
  meter.value = node.used;
  meter.setAttribute("aria-label", `${node.node_id} 已用 GPU`);
  card.append(meter, element("small", `已用 ${node.used} · 总量 ${node.capacity}`));
  return card;
}

function taskRow(task) {
  const row = document.createElement("tr");
  for (const value of [task.id, task.name, task.gpu_count, task.status, task.node_id ?? "—"]) {
    row.append(element("td", value));
  }
  if (task.status === "QUEUED") row.cells[3].append(element("small", queuedReason));
  const actions = row.insertCell();
  function addAction(label, action) {
    const button = element("button", label);
    button.type = "button";
    button.addEventListener("click", () => writeTask(`/api/tasks/${task.id}/${action}`, button));
    actions.append(button);
  }
  if (task.status === "RUNNING") addAction("完成", "complete");
  if (["RUNNING", "QUEUED"].includes(task.status)) addAction("取消", "cancel");
  return row;
}

async function refreshOverview() {
  const revision = ++latestRefresh;
  try {
    const {tasks, nodes} = await request("/api/overview");
    if (revision !== latestRefresh) return;
    document.querySelector("#nodes").replaceChildren(...nodes.map(nodeCard));
    const rows = tasks.map(taskRow);
    if (!rows.length) {
      const row = document.createElement("tr");
      const cell = row.insertCell();
      cell.colSpan = 6;
      cell.textContent = "暂无任务";
      rows.push(row);
    }
    document.querySelector("#tasks").replaceChildren(...rows);
    readError.textContent = "";
  } catch (error) {
    if (revision === latestRefresh) readError.textContent = `总览刷新失败 · ${error.message}`;
  }
}

async function writeTask(path, button, payload) {
  button.disabled = true;
  feedback.textContent = "";
  try {
    const options = {method: "POST"};
    if (payload) {
      options.headers = {"Content-Type": "application/json"};
      options.body = JSON.stringify(payload);
    }
    const task = await request(path, options);
    feedback.className = "";
    feedback.textContent = `任务 #${task.id} · ${task.status}${task.status === "QUEUED" ? " · " + queuedReason : ""}`;
    if (payload) form.reset();
  } catch (error) {
    feedback.className = "error";
    feedback.textContent = error.message;
  } finally {
    await refreshOverview();
    button.disabled = false;
  }
}

form.addEventListener("submit", event => {
  event.preventDefault();
  writeTask("/api/tasks", form.querySelector("button"), {
    name: form.elements.name.value,
    gpu_count: form.elements.gpu_count.valueAsNumber
  });
});
document.querySelector("#refresh").addEventListener("click", refreshOverview);
refreshOverview();
