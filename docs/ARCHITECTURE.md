# Mini AI Computing Platform 架构与数据流

平台通过同一个 FastAPI 应用提供 GPU 任务控制台和 HTTP 接口。默认以模拟模式运行，在固定的两个节点上分配逻辑 GPU 卡号。Kubernetes 模式将任务交给 Job 控制器和集群调度器，任务历史保存在 Job 对象中。两种模式由启动配置选择。[运行说明](../README.md) · [应用入口](../app/main.py)

## 1. 总体架构

```mermaid
flowchart TD
    Browser["浏览器控制台"] -->|"同源 HTTP"| Web["FastAPI · 静态资源与 JSON API"]
    Web -->|"simulation"| Sim["TaskService"]
    Web -->|"kubernetes"| Cluster["KubernetesTaskService"]
    Sim -->|"等待队列和空闲卡号"| Planner["plan_allocations"]
    Sim -->|"事务内读写"| Storage["storage.py"]
    Storage -->|"默认"| SQLite[("SQLite")]
    Storage -->|"配置共享数据库时"| PG[("PostgreSQL")]
    Cluster -->|"创建或挂起 Job，查询 Job、Pod 和 Node"| K8s["Kubernetes API"]
    K8s --> Controller["Job 控制器和 Kubernetes 调度器"]
    Controller --> Pods["GPU 工作负载 Pod"]
```

| 模式 | 启动配置 | 状态与资源来源 |
| --- | --- | --- |
| 本地模拟 | `PLATFORM_BACKEND=simulation`（默认），使用 SQLite | `tasks` 与 `gpu_allocations` 保存任务和卡号。固定容量为 `node-a=4`、`node-b=2`。 |
| 多副本模拟 | 模拟模式下配置 `PLATFORM_DATABASE_URL` | 所有副本连接同一可写 PostgreSQL 主库和 schema，并使用相同的调度策略。 |
| Kubernetes | `PLATFORM_BACKEND=kubernetes` | Job 和 Pod 提供任务状态。Node 的可分配量与已绑定 Pod 的请求量提供资源视图。部署清单运行两个无状态 API 副本。 |

模拟模式默认使用 `data/platform.sqlite3`。`PLATFORM_DB_PATH` 可覆盖路径。未设置该变量、默认文件尚未创建且旧版 `data/app.db` 存在时，应用打开旧文件。配置了 PostgreSQL URL 时，模拟任务使用共享数据库。[配置解析](../app/config.py) · [集群部署清单](../deploy/kubernetes/platform.yaml)

## 2. 模块、接口与职责

| 模块 | 职责及入口 |
| --- | --- |
| [页面与交互](../app/static/app.js) | 提交任务、完成或取消、刷新总览、筛选和查看详情。 |
| [浏览器调度推演](../app/static/scheduler-model.js) | 模拟模式根据快照与历史运行时长估算占用、补位和等待时间。 |
| [HTTP API](../app/api.py) | 校验路径和请求体，调用启动时选定的服务，将业务异常转换为 HTTP 响应。 |
| [模拟任务服务](../app/service.py) | `submit()`、`finish()` 与启动恢复调用同一个 `schedule()`，把分配结果写入调用方的事务。 |
| [模拟调度器](../app/scheduler.py) | `plan_allocations()` 输入按 ID 排序的等待任务、逐节点空闲卡号、节点容量和策略，返回有序的任务、节点与卡号。 |
| [模拟存储层](../app/storage.py) | `transaction()` 管理连接和事务。存储函数查询队列、按原状态更新任务并读写卡号。 |
| [Kubernetes 任务服务](../app/kubernetes_service.py) | 构造和提交 Job，通过 Job 与所属 Pod 推导任务状态，并用 Node 和 Pod 构建资源视图。 |

### HTTP 接口约定

| 请求 | 成功响应 | 主要边界 |
| --- | --- | --- |
| `POST /api/tasks` | 201，返回调度后的模拟任务或已创建的 Job 任务 | `name` 去除首尾空白后须非空，`gpu_count` 必须是 1–4 的 JSON 整数。无效参数或提交键返回 422。同键异参返回 409。 |
| `GET /api/overview` | 200，返回 `tasks` 与 `nodes` | 模拟模式从同一数据库快照读取并返回 `scheduling_policy`。Kubernetes 模式返回 `backend: "kubernetes"`，Job、Pod 与 Node 来自多次集群 API 请求。 |
| `GET /api/tasks`、`GET /api/nodes`、`GET /api/tasks/{id}` | 200，返回任务列表、节点列表或任务详情 | 合法但不存在的任务 ID 返回 404。任务 ID 路径参数必须是 1 到 `2^63−1` 的整数。所有任务响应中的 `id` 在 `2^53` 以下为 JSON 整数，从 `2^53` 起为精确的十进制字符串。 |
| `POST /api/tasks/{id}/complete`、`POST /api/tasks/{id}/cancel` | 200，返回任务记录 | 不存在返回 404，非法状态转换返回 409。模拟模式可手动完成。Kubernetes 模式由 Job 控制器确认完成，取消过程可能先返回 `CANCELING`。 |
| `GET /readyz` | 204 / 503 | 模拟模式在写事务内执行零行更新并读取节点分配与队首记录，数据库只读或不可用时返回 503。Kubernetes 模式确认任务命名空间存在且未进入删除流程，检查 Job、Pod 和 Node 的列表权限，并核验任务命名空间的 Job 创建、单条读取与更新权限。 |

`Idempotency-Key` 为可选提交请求头，接受 1–128 个 ASCII 字符，允许字母、数字和 `._:-`。模拟模式比较规范化后的名称与 GPU 数量。同键同参返回已有任务的当前记录，即使任务已进入终态也保留原 ID。省略键会创建新任务。数据库繁忙和集群 API 请求失败等已处理的故障返回 503。[路由和错误映射](../app/api.py) · [提交逻辑](../app/service.py)

模拟模式完成或取消任务时，响应头 `Task-Previous-Status` 给出该事务读取的原状态，`Task-Started-Ids` 列出该事务调度启动的任务 ID，以逗号分隔。幂等重试的原状态就是当前终态，启动列表为空。

### 页面同步与预测

`app.js` 在打开页面、手动刷新及写操作成功后请求 `/api/overview`。默认每 2 秒轮询一次，隐藏标签页会暂停定时轮询，读取失败时指数退避。页面只应用最新发起的总览请求结果，写操作成功后可通过 `BroadcastChannel` 通知其他标签页刷新。提交尚未成功时，当前页面以相同请求体重试会沿用原提交键。[页面同步和提交](../app/static/app.js)

模拟模式使用 `gpu_ids` 显示当前分配，基于已完成任务的运行时长中位数或页面配置的默认时长推演等待。预测作为界面提示，实际状态与分配以 API 返回为准。Kubernetes 模式展示 Job 的状态和等待原因，节点视图显示 GPU 请求量。[浏览器调度模型](../app/static/scheduler-model.js)

## 3. 模拟任务的写入、查询与恢复

### 3.1 提交、完成与取消

SQLite 在写请求开始时执行 `BEGIN IMMEDIATE`。PostgreSQL 在读取任务与资源前取得事务级 advisory lock。`TaskService.submit()` 和 `finish()` 都在退出写事务之后返回响应。[事务入口](../app/storage.py) · [任务服务](../app/service.py)

```mermaid
sequenceDiagram
    participant API as HTTP API
    participant S as TaskService
    participant DB as 存储事务
    participant P as plan_allocations
    API->>S: 提交、完成或取消
    S->>DB: 开启写事务并取得写锁
    alt 首次提交
        S->>DB: 插入 QUEUED，记录可选提交键
    else 合法的首次状态转换
        S->>DB: 写入终态与结束时间，清空节点并删除任务卡号
    end
    S->>DB: 读取按 ID 排序的等待队列与当前空闲卡号
    S->>P: 根据节点容量和策略计算本轮分配
    P-->>S: 任务 ID、节点、卡号
    S->>DB: 写入 RUNNING、启动时间和卡号
    S->>DB: 读取结果并提交
    S-->>API: 返回 201 或 200
```

有状态变化时，更新任务、释放卡号、给等待任务补位及记录时间戳在同一个写事务内提交。取消排队任务也会重调度，移除队首可解除 FIFO 阻塞或解除公平回填的卡号预留。命中同键同参提交或重复同一终态操作时，服务直接返回已有记录。非法转换返回 409，异常中的写事务整体回滚。[状态转换与补位](../app/service.py) · [分配和释放 SQL](../app/storage.py)

### 3.2 查询总览

`TaskService.overview()` 在同一个读事务内读取任务与卡号，再构建节点视图。两个查询共享数据库快照，所以完成操作与补位只会一起出现在下一次可见的快照中。单独调用任务或节点接口时，每个请求各自读取。[总览实现](../app/service.py)

例如 A（4 卡）和 B（2 卡）占满节点，C（1 卡）排队。完成 A 后，C 在 `node-a` 运行。其他连接看到的余量从 `(0, 0)` 直接变为 `(3, 0)`。再次完成 A 返回原终态，C 的卡号和占用保持一致。[HTTP 验收用例](../tests/test_api.py)

### 3.3 启动与重启

`storage.initialize()` 在写事务中建立或校验结构。SQLite 校验数据库、主键和外键，初始化后启用 WAL。两种数据库都要求任务 ID 大于 0，并校验任务状态、时间戳、实际分配数量与节点。旧版本的运行任务按 ID 顺序补齐逻辑卡号，原节点与时间戳保留。PostgreSQL 会将旧分配表的 `task_id` 升级为与任务主键相同的 `BIGINT`，应用账号需有该表的修改权限。迁移失败会回滚当次事务并阻止启动。[初始化与恢复](../app/storage.py)

存储就绪后，`TaskService.initialize()` 在另一个写事务中用当前策略重新检查等待队列。已分配的卡号仍由原任务占用，所以正常重启和切换调度策略都能从持久化状态继续处理已有队列。[启动调度](../app/service.py) · [恢复验收](../tests/test_recovery.py) · [卡号迁移验收](../tests/test_scheduling_api.py)

## 4. 模拟存储与调度策略

### 4.1 持久化结构与节点视图

| 结构 | 持久化内容与约束 |
| --- | --- |
| `tasks` | ID、名称、申请量、状态、当前节点、创建／启动／结束时间与可选 `submission_key`。仅 `RUNNING` 任务持有节点。SQLite 使用自增整数主键，PostgreSQL 使用 `BIGINT` identity 主键。 |
| `gpu_allocations` | 每张已分配逻辑卡对应一行 `(node_id, gpu_id, task_id)`。主键 `(node_id, gpu_id)` 保证同一张卡只能分给一个任务。`task_id` 外键指向任务。 |
| 索引 | `(status, id)` 支持等待队列，`(status, node_id)` 支持按状态与节点查询，`(task_id, gpu_id)` 用于读取任务卡号。非空 `submission_key` 有唯一索引。 |

任务队列是 `tasks` 中按持久化 ID 升序排列的 `QUEUED` 记录。查询时，运行任务的 `gpu_ids` 来自分配表，其余任务返回空列表。节点的 `used` 来自已分配卡号，`free` 包含全部空闲卡，`available_to_new` 表示考虑当前队首和策略后，新任务可使用的空闲卡数。[表结构和节点查询](../app/storage.py) · [响应模型](../app/models.py)

### 4.2 策略与卡号选择

默认策略为 `fair_backfill`，可用 `GPU_SCHEDULING_POLICY` 配置。候选节点必须能单独容纳任务。对候选节点，调度器选择分配后可用余量最小的节点，余量相同时选择名称排序靠前的节点。每次分配都会从本轮工作集合中移除相应卡号。[策略配置](../app/main.py) · [调度算法](../app/scheduler.py)

| 策略 | 本轮遇到首个放不下的任务 |
| --- | --- |
| `fifo` | 停止扫描，后续任务等待。 |
| `greedy_backfill` | 继续扫描后续任务，可使用剩余的所有空闲卡。 |
| `fair_backfill`（默认） | 为这个任务选择总容量最小且能承接它的节点，平局按节点名。假设它需要 `k` 张 GPU，则在该节点保护编号 `0` 至 `k−1` 的卡。本轮后续任务只能使用未被保护的空闲卡。 |

公平回填的预留由等待队列和节点容量推导。每轮重新调度时，前序任务仍可先尝试任何能承接它的节点。卡号分配优先选择最小的足够长的连续空闲段，按低编号取卡。单段不足时，先取最长段，再处理剩余需求。详见 `backfill_slots()` 和 `choose_gpu_ids()`。[卡号选择实现](../app/scheduler.py)

## 5. 模拟任务状态与重试

```mermaid
stateDiagram-v2
    [*] --> QUEUED
    QUEUED --> RUNNING: 获配节点和卡号
    QUEUED --> CANCELED: 用户取消
    RUNNING --> COMPLETED: 用户完成
    RUNNING --> CANCELED: 用户取消
```

| 当前状态 | 完成 | 取消 |
| --- | --- | --- |
| `QUEUED` | 409，状态不变 | 200，退出队列并触发重调度 |
| `RUNNING` | 200，写入 `COMPLETED`，释放并补位 | 200，写入 `CANCELED`，释放并补位 |
| `COMPLETED` | 200，返回原记录 | 409，状态不变 |
| `CANCELED` | 409，状态不变 | 200，返回原记录 |

完成与取消同时到达同一运行任务时，先提交的操作确定终态，另一个相反动作返回 409。重复终态操作返回原时间戳。提交响应丢失后，客户端可用同一个 `Idempotency-Key` 和原参数重新提交，以获取原任务的当前记录。[状态机与验证](../app/service.py) · [并发测试](../tests/test_concurrency.py)

## 6. 模拟模式的并发、快照与失败语义

| 边界 | 本地 SQLite | 共享 PostgreSQL |
| --- | --- | --- |
| 写入 | 每次请求使用独立连接。`BEGIN IMMEDIATE` 在读取原状态和余量前取得写锁。 | 写事务使用 `READ COMMITTED`，在读取业务数据前取得固定的 `pg_advisory_xact_lock`。等待锁结束后的查询能看到前一个写事务的提交。 |
| 读快照 | 短读事务在第一次读取时确定快照。WAL 允许读者继续看到写入前的完整状态。 | `REPEATABLE READ READ ONLY` 让任务与节点读取共享同一快照。 |
| 等待与失败 | SQLite 连接的等待上限为 3 秒。请求中的忙锁或锁定异常映射为 503。 | 连接和锁等待均配置 3 秒超时。写事务设置 30 秒事务内空闲超时。已处理的连接或锁异常映射为 503。 |
| 启动与恢复 | 建表、迁移和检验在写事务中执行，之后用当前策略重扫队列。 | 初始化和启动调度也使用同一 advisory lock 协议。所有副本使用相同的存储与策略配置。 |

每次释放与由此产生的全部补位作为一个事务提交。更新带有原状态条件，卡号主键防止重复分配。[数据库事务与错误映射](../app/storage.py)

### 6.1 共享 PostgreSQL 的多副本模式

各副本使用 UTF-8 客户端编码读写任务名称。创建、启动和结束时间取自共享数据库，后续状态转换的时间至少等于该任务已有的创建和启动时间。[存储实现](../app/storage.py)

副本共享同一套任务、卡号与去重键。请求在事务开始阶段取得同一把写锁，所以两个副本同时争最后 1 张卡时，先提交者获配，随后取得锁的副本读到已更新的余量。增加副本可以分担请求和读流量，调度写入仍按事务串行化。若写入期间数据库会话断开，未提交的任务状态与卡号变更一起回滚。[双进程验收](../tests/test_replicas.py)

## 7. Kubernetes Job 执行路径

`KubernetesTaskService.submit()` 使用 Kubernetes Python 客户端创建一个 `batch/v1 Job`。Job 的目标成功次数与并行度均为 1，默认工作负载运行 `nvidia-smi -L`。容器的 `requests["nvidia.com/gpu"]` 和 `limits["nvidia.com/gpu"]` 均取用户申请量。Pod 的节点由 Kubernetes 调度器选择，设备分配取决于集群 GPU 运行时和设备插件。[Job 构造](../app/kubernetes_service.py) · [部署与实卡验收](kubernetes.md)

有提交键时，服务以键的 SHA-256 摘要生成确定的任务 ID 和 Job 名称，并保存完整摘要以处理碰撞。副本同时创建同名 Job 时，成功创建的对象是唯一记录。遇到名称冲突时重读 Job，并核对归属、提交键摘要、名称与 GPU 数量。同键同参返回原任务的当前状态，冲突请求返回 409。Job 保留期间，重启后的副本仍可查询任务和识别对应的重试。[集群幂等提交](../app/kubernetes_service.py)

| API 状态 | 当前实现的判定 |
| --- | --- |
| `QUEUED` | Job 已创建，等待 Pod 创建、调度或启动。可从 Pod 条件或容器等待状态得到原因。 |
| `RUNNING` | 所属 Pod 为运行态，且工作负载容器已进入运行。节点取自 Pod。 |
| `FINISHING` | Job 已满足成功或失败判据，或已有执行记录且没有正在运行或等待启动的工作负载。工作负载退出后，即使日志边车仍运行，平台也会停止计算排队需求，等待控制器写入终态。 |
| `COMPLETED`、`FAILED` | Job 的 `Complete=True` 或 `Failed=True` 决定终态。 |
| `CANCELING`、`CANCELED` | 取消附带 Job 的 `resourceVersion` 并设置 `spec.suspend=true`。修改冲突后重读 Job，取消路径最多尝试三轮。Job 出现 `Suspended=True`、没有未终态 Pod，且 Job 的 `active` 与 `terminating` 均为空或 0 时，返回 `CANCELED`。 |

Kubernetes 模式的 `/complete` 仅对已经 `COMPLETED` 的 Job 返回 200 并回显当前状态，其余状态返回 409。重复取消正在取消或已取消的任务返回当前记录。已经结束或进入成功／失败收尾的 Job 拒绝新的取消请求。[状态推导和取消](../app/kubernetes_service.py)

`/api/overview` 先读取跨命名空间的 Pod，再结合任务命名空间的 Job 与 Node 清单。节点容量取自 `status.allocatable`。使用量包含所有命名空间中已绑定且未终止的 Pod 的有效 GPU 请求，考虑初始化容器、可重启边车与 Pod overhead。空闲量按 `max(0, capacity − used)` 计算。在 Job、Pod、Node 分别读取期间，控制器仍可能推进状态，因此页面可短暂看到不同时间的视图。这里统计资源请求量，实卡占用可通过工作负载日志核对。[资源统计实现](../app/kubernetes_service.py) · [集群资源视图验收](../tests/test_kubernetes.py)

随附部署通过 ClusterIP Service 暴露 API，给平台 ServiceAccount 授予任务命名空间内的 Job 读写权限和集群级 Node、Pod 列表权限。两个 API 副本共读同一批 Job，Job Pod 关闭 ServiceAccount 令牌自动挂载。[部署与就绪探针](../deploy/kubernetes/platform.yaml) · [RBAC](../deploy/kubernetes/rbac.yaml)

## 8. 仓库目录

```text
app/
  main.py、config.py、api.py、models.py
  service.py、storage.py、scheduler.py
  kubernetes_service.py
  static/
    index.html、app.js、console-ui.js、cluster-view.js、task-view.js、scheduler-model.js、styles.css
deploy/kubernetes/       API Deployment、Service、RBAC 与 Kustomize
examples/kubernetes/     单卡 Job 示例
tests/                   API、并发、多副本、恢复、调度、集群和页面验收
benchmarks/              调度、存储、就绪检查、Job 生命周期与控制台回放脚本
docs/                    需求与验收、架构、集群部署、AI 使用说明及调度对比图
data/                    本地 SQLite 运行时目录，由应用按需创建
```

## 9. 风险与验收场景

### 9.1 核对余量（2，1）

默认公平回填下，从空集群依次提交 1 卡和 2 卡。1 卡任务占 `node-b` 的 GPU 0，2 卡任务占 `node-a` 的 GPU 0、1。此时两节点的 `free` 是 `(2, 1)`，空闲卡号分别为 `[2, 3]` 和 `[1]`。再提交 3 卡任务，任一节点都无法单独承接，任务保持 `QUEUED`。调度器在 `node-a` 预留 GPU 0–2，此后两节点的 `available_to_new` 均为 1。

| 策略与布局 | 紧接着提交 1 卡的结果 |
| --- | --- |
| 默认公平回填，`node-a` 空闲 GPU 2、3 | 两节点各有 1 张卡可回填，按节点名打破平局，分到 `node-a` 的 GPU 3。实际空闲量变成 `(1, 1)`。 |
| 默认公平回填，`node-a` 空闲 GPU 0、1 | 两张空闲卡都供 3 卡任务预留。1 卡任务分到 `node-b` 的 GPU 1，实际空闲量变成 `(2, 0)`。要复现这个布局，可在原有 1 卡和 2 卡任务之后，再提交一个占 `node-a` GPU 2、3 的 2 卡任务，然后完成占 GPU 0、1 的 2 卡任务。 |
| 贪心回填 | 两种布局下都选择分配后余量最小的 `node-b`，分到 GPU 1。 |
| 严格 FIFO | 两种布局下都等待队首，1 卡任务也进入 `QUEUED`。 |

空集群单独提交一个 2 卡任务时，仍会优先落到 `node-b`。验证时从 `/api/tasks` 读任务的节点与卡号，从 `/api/overview` 区分实际空闲与可供新任务使用的卡数。[API 场景](../tests/test_api.py) · [策略切换场景](../tests/test_scheduling_api.py)

### 9.2 并发与故障验收

| 风险 | 仓库中的验收 |
| --- | --- |
| 超分、重复释放或总览混入两个时刻 | 并发争最后 1 卡仅一个任务获配。同一任务只能写入一个终态。在已有读快照中触发释放，任务与节点仍保持一致。[SQLite 并发用例](../tests/test_concurrency.py) |
| 释放后补位失败或数据库连接中断 | 注入补位故障，事务须保留原运行任务、原等待任务和 GPU 占用。两个真实 Uvicorn 进程的 PostgreSQL 用例验证会话中断和事务回滚。[回滚与多副本](../tests/test_replicas.py) |
| 旧库和重启导致卡号漂移 | 验证旧库补齐卡号、重启保留 ID 和仍在运行的卡号，以及按持久化顺序补位。[恢复用例](../tests/test_recovery.py) · [卡号与策略用例](../tests/test_scheduling_api.py) |
| Job 与控制台状态不一致 | 用替代 Kubernetes API 响应验证 Job 请求、跨副本重试、资源统计与取消状态。真实 GPU 分配可按单卡部署步骤核对。[集群接口用例](../tests/test_kubernetes.py) · [单卡验收](kubernetes.md) |
