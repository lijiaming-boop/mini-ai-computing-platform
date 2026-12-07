# mini-ai-computing-platform
Mini AI Computing Platform（迷你智算平台）— GPU 任务管理与调度平台，爱诗科技 7 天开放式项目

## 本地运行

在本分支的仓库根目录运行以下命令。已验证环境为 Windows、Python 3.12.4 和 SQLite 3.45.3。SQLite 随 Python 提供。

```bash
python -m venv .venv
```

PowerShell 中运行 `.\.venv\Scripts\Activate.ps1` 激活环境，Linux 或 macOS 中运行 `source .venv/bin/activate`。随后安装依赖并启动服务。

```bash
python -m pip install -r requirements.txt
python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

启动日志会打印数据库绝对路径。新环境默认使用仓库下的 `data/platform.sqlite3`。若默认文件尚未创建且已有 Day 1 的 `data/app.db`，服务会继续打开旧库。运行用户需要能写入数据目录。[GPU 任务管理页面](http://127.0.0.1:8000/) · [交互式 API 文档](http://127.0.0.1:8000/docs)

如需独立演示库，可在启动前设置环境变量 `PLATFORM_DB_PATH`，相对路径以仓库根目录为基准。例如在 PowerShell 中执行 `$env:PLATFORM_DB_PATH = "data/demo.sqlite3"`，在 Bash 中执行 `export PLATFORM_DB_PATH=data/demo.sqlite3`。选用新文件可从空集群开始演示。重启时使用同一文件，服务会校验已保存的任务与节点占用，并按原任务 ID 接续队列。

### 页面验收

| 在空集群中依次操作 | 页面应显示的结果 |
| --- | --- |
| 提交 A，申请 4 卡 | A 在 `node-a` 运行，节点空闲量分别为 0、2。 |
| 提交 B，申请 2 卡 | B 在 `node-b` 运行，两节点都已用满。 |
| 提交 C，申请 1 卡 | C 为 `QUEUED`，当前节点为空，页面解释排队原因。 |
| 停止服务，用原命令和数据库路径重新启动并刷新页面 | A、B 的运行节点以及 C 的 ID 和排队状态均可复查。 |
| 完成 A | C 自动在 `node-a` 运行，节点空闲量变为 3、0。 |
| 通过 API 文档对 A 再执行一次完成 | 返回 A 的原终态记录，C 继续占用 1 卡。 |
| 取消 C | C 为 `CANCELED`，节点空闲量变为 4、0。 |
| 申请 5 卡 | 表单显示 HTTP 422 和合法 GPU 数量范围，任务列表保持原样。 |

### 架构与技术栈

- **页面与接口**　一个 FastAPI 进程提供原生 HTML、CSS、JavaScript 和七个 JSON 接口。表单通过同源 HTTP 请求提交，页面随后用一次 `GET /api/overview` 同步更新任务表和节点卡片。
- **任务与调度**　Pydantic 校验名称和 GPU 数量。任务服务在一个 `BEGIN IMMEDIATE` 事务内更新状态并调度。纯函数按持久化 ID 的入队顺序扫描，对每个任务选择分配后余量最少的节点，平局按节点名排序。
- **存储**　SQLite 的 `tasks` 表保存状态、节点与 UTC 时间戳。节点用量由当前运行任务汇总。总览在同一读事务中读取任务和余量。依赖版本见 [requirements.txt](requirements.txt)。

### 运行测试

在仓库根目录激活上述虚拟环境后执行以下命令。测试使用独立的临时数据库，覆盖调度、状态转换、并发争卡、查询快照、补位失败回滚，以及重新打开同一数据库后的队列顺序。

```bash
python -m pytest -q
```

### 已知限制

当前交付模拟两台固定节点的六张 GPU，任务只能在单个节点上运行，结束时间由用户手动决定。队首放不下时，小任务可以先运行，持续到来的小任务可能延长大任务的等待时间。提交请求没有去重键，遇到连接中断时应先刷新任务列表再决定是否重试。

### 项目文档

[需求与验收场景](docs/REQUIREMENTS.md) · [最终决策](docs/DECISIONS.md) · [架构、数据流与接口](docs/ARCHITECTURE.md)

历史设计记录见 [需求讨论](docs/REQUIREMENTS_DISCUSSION.md)、[C++ 可行性评估](docs/CPP_EVALUATION.md) 和 [C++ 与 Python 对比](docs/CPP_VS_PYTHON.md)。
