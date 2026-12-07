# mini-ai-computing-platform
Mini AI Computing Platform（迷你智算平台）— GPU 任务管理与调度平台，爱诗科技 7 天开放式项目

## 本地运行

在本分支根目录创建虚拟环境。本分支测试使用 Python 3.12.4 和 SQLite 3.45.3。SQLite 随 Python 提供，前端无需构建。以下为 Linux/macOS 命令。Windows PowerShell 可用 `python -m venv .venv` 创建环境，用 `.\.venv\Scripts\Activate.ps1` 激活。

```bash
python3.12 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

打开 [GPU 任务管理页面](http://127.0.0.1:8000/) 或 [交互式 API 文档](http://127.0.0.1:8000/docs)。首次启动会创建 `data/app.db` 并记录绝对路径。运行用户需要能写入 `data/`。重启同一份检出会继续使用原数据库。需要空集群演示时，可使用另一份干净检出。

### 页面验收

| 在空集群中依次操作 | 页面应显示的结果 |
| --- | --- |
| 提交 A，申请 4 卡 | A 在 `node-a` 运行，节点空闲量分别为 0、2。 |
| 提交 B，申请 2 卡 | B 在 `node-b` 运行，两节点都已用满。 |
| 提交 C，申请 1 卡 | C 为 `QUEUED`，当前节点为空，页面解释排队原因。 |
| 完成 A | C 自动在 `node-a` 运行，节点空闲量变为 3、0。 |
| 申请 5 卡 | 表单显示 HTTP 422 和合法 GPU 数量范围，任务列表保持原样。 |

### 架构与技术栈

- **页面与接口**　一个 FastAPI 进程提供原生 HTML、CSS、JavaScript 和七个 JSON 接口。表单通过同源 HTTP 请求提交，页面随后用一次 `GET /api/overview` 同步更新任务表和节点卡片。
- **任务与调度**　Pydantic 校验名称和 GPU 数量。提交、完成、取消都会在同一个 SQLite 写事务中更新状态、释放或分配 GPU，并重新调度等待队列。
- **存储**　`tasks` 保存状态、节点和 UTC 时间戳，`gpu_allocations` 保存运行任务的节点与卡号，主键 `(node_id, gpu_id)` 保证整卡独占。首次打开旧版数据库时，系统按任务 ID 顺序为运行任务补齐卡号，保留原节点和时间戳。依赖版本见 [requirements.txt](requirements.txt)。

### GPU 调度策略

默认使用 `fair_backfill`。三个策略都按持久化任务 ID 排队，任务在单个节点申请 1–4 张整卡。可在启动前设置环境变量 `GPU_SCHEDULING_POLICY`。例如在 PowerShell 执行 `$env:GPU_SCHEDULING_POLICY = "fifo"`，在 Bash 执行 `export GPU_SCHEDULING_POLICY=fifo`。重启服务后，新策略会立即检查现有等待队列，运行任务继续使用原卡号。

| 策略值 | 队首暂时放不下时 | 取舍 |
| --- | --- | --- |
| `fifo` | 停止本轮分配，直到队首运行或取消 | 严格保序，其他节点即使有空卡，小任务也可能等待 |
| `greedy_backfill` | 继续分配所有能放下的任务 | 空卡可立即复用，持续的小任务可能反复抢走大任务所需的卡 |
| `fair_backfill` | 为最早受阻任务保留一组确定的卡号，后续任务可使用其余卡 | 可同时推进大、小任务，有时需让已释放的卡暂时空闲 |

公平回填选择总容量最小且能承接队首的节点，平局按节点名。假设队首需要 3 卡，它在 4 卡的 `node-a` 上保护 GPU 0、1、2。每张受保护的卡释放后会留给队首；GPU 3 和 `node-b` 仍可回填。每轮先尝试让队首在任一合适节点启动，因此其他卡先凑齐时也能开跑。只要在运行的任务最终释放资源，每个已入队任务前面的任务数量有限，轮到队首后就能取得所需的卡。任务结束时间由用户决定，等待时间没有固定的秒数上限。

**节点与卡号选择。** 对可启动的任务，三个策略都选择放入后可分配余量最少的节点，平局按节点名。节点内优先使用最小的足够长的连续空闲段，从低编号端取卡，保留较长的空闲段。如果单段不足，先取最长段，再为剩余需求选段，尽量减少一次分配跨越的段数。卡号表示模拟节点中的逻辑位置。任务接口的 `gpu_ids` 返回实际分配的卡号，`/api/overview` 返回 `scheduling_policy`。节点的 `free` 包含所有空闲卡，`available_to_new` 表示此刻新任务可用的卡数。

### 运行测试

在仓库根目录激活上述虚拟环境后执行以下命令。pytest 直接测试调度函数，API 测试通过 HTTPX TestClient 使用独立的临时数据库。

```bash
python -m pytest -q
python -m pytest -q -s tests/test_scheduler_workloads.py
```

第二条命令用相同的到达与释放时刻回放生产调度函数。图表给出各策略从任务到达到启动的等待轮数，每轮先合并释放与到达事件，再调度一次。

![两组混合负载下三种 GPU 调度策略的等待轮数，完整数值见下表](docs/gpu-scheduling-wait-times.svg)

| 工作负载与观察任务 | FIFO | 贪心回填 | 公平回填 |
| --- | ---: | ---: | ---: |
| 持续到达 1 卡任务时，先到的 4 卡任务 | 4 | 15 | 4 |
| 同一负载中，首个 1 卡任务 | 4 | 0 | 0 |
| 同一负载中，24 个 1 卡任务的最长等待 | 6 | 2 | 4 |
| 持续到达 4 卡任务时，其间到达的 1 卡任务 | 4 | 0 | 0 |

第一组先启动一个运行 5 轮的 3 卡任务，第 1 轮加入 4 卡任务，第 1–12 轮每轮再加入两个运行 3 轮的 1 卡任务。第二组让 4 卡节点先被占用 6 轮，在 4 卡任务持续到达期间提交一个 1 卡任务，另一台节点有空卡。完整测试还覆盖碎片回收、取消队首、并发提交与幂等释放、旧库迁移和启动时切换策略。

### 已知限制

本分支模拟两台固定节点的六张 GPU，未接入 GPU 驱动或 NVLink 拓扑。提交请求没有去重键，遇到连接中断时应先刷新任务列表再决定是否重试。

### 项目文档

[需求与验收场景](docs/REQUIREMENTS.md) · [最终决策](docs/DECISIONS.md) · [架构、数据流与接口](docs/ARCHITECTURE.md)

历史设计记录见 [需求讨论](docs/REQUIREMENTS_DISCUSSION.md)、[C++ 可行性评估](docs/CPP_EVALUATION.md) 和 [C++ 与 Python 对比](docs/CPP_VS_PYTHON.md)。
