# mini-ai-computing-platform
Mini AI Computing Platform（迷你智算平台）— GPU 任务管理与调度平台，爱诗科技 7 天开放式项目

## Day 1 · 本地运行

以下命令适用于 Linux 或 macOS。已检出本分支时，从创建虚拟环境开始。已验证环境为 Python 3.12.16 和 SQLite 3.53.1。SQLite 随 Python 提供，前端无需安装 Node.js 或构建。

```bash
git clone --branch feat/day1-skeleton https://github.com/lijiaming-boop/mini-ai-computing-platform.git
cd mini-ai-computing-platform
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
- **任务与调度**　Pydantic 校验名称和 GPU 数量。任务服务在一个 `BEGIN IMMEDIATE` 事务内更新状态并调度。纯函数按持久化 ID 的入队顺序扫描，对每个任务选择分配后余量最少的节点，平局按节点名排序。
- **存储**　SQLite 的 `tasks` 表保存状态、节点与 UTC 时间戳。节点用量由当前运行任务汇总。总览在同一读事务中读取任务和余量。依赖版本见 [requirements.txt](requirements.txt)。

### 运行测试

在仓库根目录激活上述虚拟环境后执行以下命令。pytest 直接测试调度函数，API 测试通过 HTTPX TestClient 使用独立的临时数据库。

```bash
python -m pytest -q
```

### 已知限制

当前交付模拟两台固定节点的六张 GPU，任务只能在单个节点上运行，结束时间由用户手动决定。队首放不下时，小任务可以先运行，持续到来的小任务可能延长大任务的等待时间。提交请求没有去重键，遇到连接中断时应先刷新任务列表再决定是否重试。Day 1 自动化覆盖调度与 HTTP 冒烟场景，并发压力与故障恢复的专项验证留待后续。

### 项目文档

[需求与验收场景](docs/REQUIREMENTS.md) · [最终决策](docs/DECISIONS.md) · [架构、数据流与接口](docs/ARCHITECTURE.md)

历史设计记录见 [需求讨论](docs/REQUIREMENTS_DISCUSSION.md)、[C++ 可行性评估](docs/CPP_EVALUATION.md) 和 [C++ 与 Python 对比](docs/CPP_VS_PYTHON.md)。
