# mini-ai-computing-platform
Mini AI Computing Platform（迷你智算平台）— GPU 任务管理与调度平台，爱诗科技 7 天开放式项目

首次体验可直接在本机运行。用 Python 和浏览器就能完成 6 个验收场景，无需真实 GPU 或 Kubernetes 集群。先启动服务，再依次提交 4 卡、2 卡、1 卡任务，观察资源释放后队列如何自动补位。

[本地启动](#本地模拟运行) · [页面验收](#页面验收) · [运行测试](#运行测试) · [交付文档](#项目文档) · [核心 PR](#关键评审与验证记录)

## 本地模拟运行

已验证环境为 Windows、Python 3.12.4 和 SQLite 3.45.3。SQLite 随 Python 提供。首次使用 Git 获取项目时执行以下命令，已有仓库可直接在根目录创建虚拟环境。

```bash
git clone https://github.com/lijiaming-boop/mini-ai-computing-platform.git
cd mini-ai-computing-platform
python -m venv .venv
```

PowerShell 中运行 `.\.venv\Scripts\Activate.ps1` 激活环境，Linux 或 macOS 中运行 `source .venv/bin/activate`。随后安装依赖并启动服务。

```bash
python -m pip install -r requirements.txt
python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

启动日志会打印数据库绝对路径。新环境默认使用仓库下的 `data/platform.sqlite3`。若默认文件尚未创建且已有旧版 `data/app.db`，服务会继续打开旧库。运行用户需要能写入数据目录。[GPU 任务管理页面](http://127.0.0.1:8000/) · [交互式 API 文档](http://127.0.0.1:8000/docs)

如需独立演示库，可在启动前设置环境变量 `PLATFORM_DB_PATH`，相对路径以仓库根目录为基准。例如在 PowerShell 中执行 `$env:PLATFORM_DB_PATH = "data/demo.sqlite3"`，在 Bash 中执行 `export PLATFORM_DB_PATH=data/demo.sqlite3`。选用新文件可从空集群开始演示。重启时使用同一文件，服务会校验已保存的任务与节点占用，并按原任务 ID 接续队列。

## 页面验收

| 在空集群中依次操作 | 页面应显示的结果 |
| --- | --- |
| 提交 A，申请 4 卡 | A 在 `node-a` 运行，节点空闲量分别为 0、2。 |
| 提交 B，申请 2 卡 | B 在 `node-b` 运行，两节点都已用满。 |
| 提交 C，申请 1 卡 | C 为 `QUEUED`，详情中分配节点为 `—`，接口 `node_id` 为 `null`。列表中的“预计”节点仅供参考，C 尚未占卡。 |
| 停止服务，用原命令和数据库路径重新启动并刷新页面 | A、B 的运行节点以及 C 的 ID 和排队状态均可复查。 |
| 完成 A | C 自动在 `node-a` 运行，节点空闲量变为 3、0。 |
| 在 `/docs` 展开 `POST /api/tasks/{id}/complete`，点 `Try it out`，填 A 的 ID 并点 `Execute` | 返回 A 的原终态记录，C 继续占用 1 卡。 |
| 取消 C | C 为 `CANCELED`，节点空闲量变为 4、0。 |
| 申请 5 卡 | 表单显示 HTTP 422 和合法 GPU 数量范围，任务列表保持原样。 |

取消排队任务、重复取消及非法输入等完整步骤见[六个必测场景](docs/REQUIREMENTS.md#3-六个必测场景)。

## 架构与技术栈

- **页面与接口**　一个 FastAPI 进程提供原生 HTML、CSS、JavaScript 和七个 JSON 接口。前端无需构建，后端用同一套模型校验请求并生成接口文档。表单通过同源 HTTP 请求提交，页面随后用一次 `GET /api/overview` 同步更新任务表和节点卡片。
- **任务与调度**　提交、完成和取消在同一个写事务中更新状态、释放或分配 GPU，并重新调度等待队列。本地 SQLite 使用 `BEGIN IMMEDIATE`，多副本通过 PostgreSQL 事务级 advisory lock 协调。
- **存储**　本地使用 SQLite 文件即可在重启后恢复任务和队列，跨主机的 API 副本通过 PostgreSQL 共享状态。`tasks` 保存状态、节点、提交去重键与 UTC 时间戳，`gpu_allocations` 保存运行任务的节点与卡号，主键 `(node_id, gpu_id)` 保证整卡独占。首次打开旧版数据库时，系统按任务 ID 顺序为运行任务补齐卡号，保留原节点和时间戳。总览在同一快照中读取任务和节点余量。依赖版本见 [requirements.txt](requirements.txt)。

### GPU 调度策略

默认使用 `fair_backfill`。三个策略都按持久化任务 ID 排队，任务在单个节点申请 1–4 张整卡。可在启动前设置环境变量 `GPU_SCHEDULING_POLICY`。例如在 PowerShell 执行 `$env:GPU_SCHEDULING_POLICY = "fifo"`，在 Bash 执行 `export GPU_SCHEDULING_POLICY=fifo`。重启服务后，新策略会立即检查现有等待队列，运行任务继续使用原卡号。

| 策略值 | 队首暂时放不下时 | 取舍 |
| --- | --- | --- |
| `fifo` | 停止本轮分配，直到队首运行或取消 | 严格保序，其他节点即使有空卡，小任务也可能等待 |
| `greedy_backfill` | 继续分配所有能放下的任务 | 空卡可立即复用，持续的小任务可能反复抢走大任务所需的卡 |
| `fair_backfill` | 为最早受阻任务保留一组确定的卡号，后续任务可使用其余卡 | 可同时推进大、小任务，有时需让已释放的卡暂时空闲 |

公平回填选择总容量最小且能承接队首的节点，平局按节点名。假设队首需要 3 卡，它在 4 卡的 `node-a` 上保护 GPU 0、1、2。每张受保护的卡释放后会留给队首；GPU 3 和 `node-b` 仍可回填。每轮先尝试让队首在任一合适节点启动，因此其他卡先凑齐时也能开跑。只要在运行的任务最终释放资源，每个已入队任务前面的任务数量有限，轮到队首后就能取得所需的卡。任务结束时间由用户决定，等待时间没有固定的秒数上限。

**节点与卡号选择。** 对可启动的任务，三个策略都选择放入后可分配余量最少的节点，平局按节点名。节点内优先使用最小的足够长的连续空闲段，从低编号端取卡，保留较长的空闲段。如果单段不足，先取最长段，再为剩余需求选段，尽量减少一次分配跨越的段数。卡号表示模拟节点中的逻辑位置。任务接口的 `gpu_ids` 返回实际分配的卡号，`/api/overview` 返回 `scheduling_policy`。节点的 `free` 包含所有空闲卡，`available_to_new` 表示此刻新任务可用的卡数。

## 运行测试

在仓库根目录激活上述虚拟环境后执行以下命令。测试使用独立的临时数据库，覆盖调度、状态转换、并发争卡、查询快照、补位失败回滚，以及重新打开同一数据库后的队列顺序。

```bash
python -m compileall -q app tests
python -m pytest -q
python -m pytest -q -s tests/test_scheduler_workloads.py
```

未设置 `TEST_DATABASE_URL` 时，全套 Python 测试的预期结果是 **60 项通过、3 项跳过**。跳过的 3 项需要独立的 PostgreSQL 测试库。配置完成后再次运行 `python -m pytest -q`，预期 **63 项通过**。

前端调度模型另有 10 项 JavaScript 测试，需要支持 `node --test` 的 Node.js（已验证 v24.15.0）。在仓库根目录执行以下命令。

```bash
node --test tests/js/scheduler_model.test.js
```

### 调度负载回放

`tests/test_scheduler_workloads.py` 用相同的到达与释放时刻回放生产调度函数。图表给出各策略从任务到达到启动的等待轮数，每轮先合并释放与到达事件，再调度一次。

![两组混合负载下三种 GPU 调度策略的等待轮数，完整数值见下表](docs/gpu-scheduling-wait-times.svg)

| 工作负载与观察任务 | FIFO | 贪心回填 | 公平回填 |
| --- | ---: | ---: | ---: |
| 持续到达 1 卡任务时，先到的 4 卡任务 | 4 | 15 | 4 |
| 同一负载中，首个 1 卡任务 | 4 | 0 | 0 |
| 同一负载中，24 个 1 卡任务的最长等待 | 6 | 2 | 4 |
| 持续到达 4 卡任务时，其间到达的 1 卡任务 | 4 | 0 | 0 |

第一组先启动一个运行 5 轮的 3 卡任务，第 1 轮加入 4 卡任务，第 1–12 轮每轮再加入两个运行 3 轮的 1 卡任务。第二组让 4 卡节点先被占用 6 轮，在 4 卡任务持续到达期间提交一个 1 卡任务，另一台节点有空卡。完整测试还覆盖碎片回收、取消队首、并发提交与幂等释放、旧库迁移和启动时切换策略。

## 模拟模式多副本运行

为模拟集群准备一个 PostgreSQL 数据库，给应用账号授予目标 schema 的建表、建索引和读写权限。若旧版分配表的任务 ID 仍为 INTEGER，首次启动还需要修改该表的权限。所有 API 副本使用同一主库、同一 schema、相同的节点容量与调度策略。在每个副本设置 `PLATFORM_DATABASE_URL` 后启动同一条 Uvicorn 命令。PowerShell 示例使用本机已配置认证的账号。

```powershell
$env:PLATFORM_DATABASE_URL = "postgresql://scheduler@localhost/platform"
python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

在第二个终端设置相同的变量，改用 `--port 8001` 即可向两个独立进程交替发送请求。跨主机部署时将地址指向同一个可写 PostgreSQL 服务。连接失败会报告错误。首次连接空库会创建空集群。从已有 SQLite 集群切换时，需先停止旧服务写入，迁移任务、提交去重键、卡号分配及 ID 序列，再让所有副本统一接流量。

`POST /api/tasks` 接受可选的 `Idempotency-Key` 请求头，可用 UUID。一次逻辑提交及其重试应使用同一个键。相同键和相同参数返回原 ID 的当前任务记录；更换参数会返回 409。省略键时每次请求都创建新任务。页面在当前页面内重试相同提交时会复用键，成功后再次提交则创建新任务。完成和取消按任务 ID 去重，终态动作可直接重试。

跨进程测试使用独立的 PostgreSQL 测试库。将 `TEST_DATABASE_URL` 设为测试库的连接 URL，确认测试账号能创建和删除临时 schema，再运行 `python -m pytest -q tests/test_replicas.py`。测试会在临时 schema 中启动两个 Uvicorn 进程，验证争卡、幂等重试、读快照与数据库会话中断后的事务回滚。

## Kubernetes GPU 任务

集群模式把每次提交转换为一个 `batch/v1` Job。页面和 API 继续接受任务名称和 1–4 张 GPU 的申请。默认负载运行 `nvidia-smi -L`，可在 Pod 日志中核对容器可见的设备。部署清单包含两个无状态 API 副本、ClusterIP Service 和访问 Job、Pod、Node 所需的 RBAC。[集群部署与验收步骤](docs/kubernetes.md) · [单卡 Job 示例](examples/kubernetes/gpu-job.yaml)

Python 测试使用替代的 API 响应验证 Job、GPU 声明、幂等重试、状态转换和资源统计。安装了 `kubectl` 后，还可以在本地渲染部署清单。此命令只输出 YAML，实际部署与单卡验收需要具备相应资源和权限的集群。

```bash
kubectl kustomize deploy/kubernetes
```

## 已知限制

模拟模式使用两台固定节点的六张逻辑 GPU，任务结束时间由用户决定。Kubernetes 模式使用 Pod 请求量展示分配，具体设备信息和实际负载可在工作负载日志中核对。

## 项目文档

[需求与六个验收场景](docs/REQUIREMENTS.md) · [架构、数据流与接口](docs/ARCHITECTURE.md) · [Kubernetes 设计与部署](docs/kubernetes.md) · [单卡 Job 示例](examples/kubernetes/gpu-job.yaml) · [AI 工具使用说明](docs/AI_USAGE.md)

## 关键评审与验证记录

| PR | 合并提交 | 改动范围与验证摘要 |
| --- | --- | --- |
| [#1 功能整合](https://github.com/lijiaming-boop/mini-ai-computing-platform/pull/1) | `a5a9255` | 汇总主线核心实现（骨架、恢复、PostgreSQL 多副本、Kubernetes Job、三策略逻辑卡号与控制台）；通过 48 项并发及接口集成用例、Chromium 与临时 K8s 双副本验证。 |
| [#2 架构文档对齐](https://github.com/lijiaming-boop/mini-ai-computing-platform/pull/2) | `b157394` | 对齐 `docs/ARCHITECTURE.md` 与当前实现，补充默认公平回填、卡号表、K8s Job 流程与 `(2, 1)` 布局示例；45 项集成用例与 6 种策略布局核对通过。 |
| [#6 模拟事务补位反馈](https://github.com/lijiaming-boop/mini-ai-computing-platform/pull/6) | `f9545ce` | 完成与取消在同一写事务返回 `Task-Previous-Status` 和 `Task-Started-Ids`；8 并发 40 轮复测（`benchmarks/transaction_feedback.py`）首次补位 `40/40`、幂等重试 `280/280`，63 项 pytest 与 10 项 JS 测试通过。 |
| [#7 K8s 收尾状态与启动时间](https://github.com/lijiaming-boop/mini-ai-computing-platform/pull/7) | `a77f8ee` | 新增 `FINISHING` 收尾态、按控制器属主 UID 关联 Pod 并持久化 `started-at` 注解；1,000 轮回放（`benchmarks/job_lifecycle.py`）收尾识别与清理后启动时间保留均为 `1,000/1,000`，63 项 pytest 与 10 项 JS 测试通过。 |
| [#8 深度就绪检查](https://github.com/lijiaming-boop/mini-ai-computing-platform/pull/8) | `19ca670` | 模拟 `/readyz` 改为写事务校验并禁止运行期自动建库，K8s `/readyz` 核验命名空间与 Job `create/get/patch` 权限并更新 RBAC；8 并发缺库故障注入（`benchmarks/readiness.py`）`40/40` 返回 503，63 项 pytest 与 10 项 JS 测试通过。 |
| [#9 数据库时钟与 64 位 ID](https://github.com/lijiaming-boop/mini-ai-computing-platform/pull/9) | `e00e5b5` | PostgreSQL 使用数据库时钟并以任务已有时间戳为下限，分配表外键升为 `BIGINT`，API 从 `2^53` 起输出十进制字符串 ID。真库边界压测（`benchmarks/postgres_ids.py`）`32/32` 大 ID 成功创建且互异，63 项 pytest 与 10 项 JS 测试通过。 |
| [#10 预测复用与卡位依赖](https://github.com/lijiaming-boop/mini-ai-computing-platform/pull/10) | `b206937` | 稳定快照复用调度推演并按卡位前任任务解释接续依赖、按 API `gpu_ids` 显示实际占卡；Chrome 压测（`benchmarks/projection_clock.py`）每 180 次 `tick()` 推演调用由 `180` 降至 `0`，63 项 pytest 与 10 项 JS 测试通过。 |
| [#11 视图拆分与交互竞态](https://github.com/lijiaming-boop/mini-ai-computing-platform/pull/11) | `a63bd86` | 将 2,765 行 `app.js` 拆分为 4 个脚本，按请求体维护幂等键并丢弃过期详情响应；Chrome 40 轮交错回放（`benchmarks/console_retries.py`）键复用、保留新草稿与详情保最新均为 `40/40`，63 项 pytest 与 10 项 JS 测试通过。 |
