# AI 工具使用说明

本页记录经项目方确认或可从源码及 GitHub PR 核对的 AI 辅助活动，覆盖前端开发、功能分支整合、系统验证和架构文档校对。[交付要求](REQUIREMENTS.md) · [关键评审与验证记录](../README.md#关键评审与验证记录)

## 使用工具与分工

前端开发由 **Antigravity** 完成。**OpenAI Codex** 用于功能分支整合、接口适配、系统验证与文档校对。Git、GitHub CLI、pytest、Playwright／Chromium、Docker、kind 和 kubectl 用于提交、部署或验证。

| 工作 | 工具与分工 | 核验证据 |
| --- | --- | --- |
| 前端开发 | Antigravity 完成 GPU 调度控制台的前端开发。 | 前端开发工具由项目方确认。[前端分支提交](https://github.com/lijiaming-boop/mini-ai-computing-platform/commit/f050672b252dd3bd4e180a8373e956fa62b19723) |
| 功能分支整合 | Codex 处理分支冲突，接通 SQLite 与 PostgreSQL 的分配链路，并对齐控制台的卡号显示与 Kubernetes Job 状态。 | 用 Git 核对各分支已纳入合并历史，检查合并后的树与测试版本一致。[功能整合 PR](https://github.com/lijiaming-boop/mini-ai-computing-platform/pull/1) |
| 并发和端到端验证 | Codex 复用现有集成用例，编写临时脚本驱动真实浏览器、HTTP 服务和临时 Kubernetes 集群。 | 核对 API 返回、逐卡分配、重启后的记录及 Kubernetes Job 状态。[验证记录](https://github.com/lijiaming-boop/mini-ai-computing-platform/pull/1) |
| 架构文档校对 | Codex 沿 FastAPI 入口、调度器、存储、控制台和 Kubernetes 客户端核对现行实现，更新文档与流程图。 | 用 API 复现调度示例，检查 Mermaid 语法及文档链接。[架构更新 PR](https://github.com/lijiaming-boop/mini-ai-computing-platform/pull/2) |

## 发现的偏差与处理

- **Codex 的首轮合并保留了几处过时的测试预期。** 集成验证发现，故障注入仍使用旧的分配函数参数，部分断言沿用贪心回填和旧的总览字段。后续按持久化卡号和默认公平回填对齐参数、任务节点与 GPU 余量，再重跑并发与 API 检查。功能整合期间未新增或运行额外的功能单测。[故障注入用例](../tests/test_concurrency.py) · [API 断言](../tests/test_api.py)
- **架构文档的 `(2, 1)` 示例遗漏了空闲卡号。** 用户提出核对后，通过 API 构造两种相同余量、不同卡号的场景。默认公平回填下，`node-a` 空闲 GPU 2、3 时，后续 1 卡任务分到 `node-a` 的 GPU 3。空闲 GPU 0、1 时，两张卡都被预留，1 卡任务分到 `node-b`。文档补上两种布局的构造步骤和策略差异。[调度复现步骤](ARCHITECTURE.md#91-核对余量21) · [架构更新 PR](https://github.com/lijiaming-boop/mini-ai-computing-platform/pull/2)

## 验证结果与范围

- **并发与事务。** 功能整合时通过 48 个现有并发与接口集成用例，包含真实 PostgreSQL 测试库和两个独立 Uvicorn 进程。覆盖并发争卡、幂等提交／释放、终态冲突、读快照和数据库会话中断后的回滚。[双进程用例](../tests/test_replicas.py) · [功能整合记录](https://github.com/lijiaming-boop/mini-ai-computing-platform/pull/1)
- **浏览器与 Kubernetes。** Chromium 连接正在运行的 FastAPI 和 SQLite，验证提交、校验、排队补位、重启恢复、完成和取消。临时 Kubernetes 集群部署两个 API 副本，验证 GPU Job 请求、缺卡排队、跨副本去重和取消。该集群没有可分配 GPU，实卡工作负载执行未验证。[页面复现步骤](../README.md#页面验收) · [单卡部署与验收](kubernetes.md)
- **文档和策略。** 架构更新时运行 45 个现有集成用例，并通过 API 验证三种策略和两种卡号布局的 6 种组合。架构文档中的 3 张 Mermaid 图通过语法检查，Kustomize 清单渲染成功。[架构更新验证记录](https://github.com/lijiaming-boop/mini-ai-computing-platform/pull/2)

## 关键 PR

| PR | 合并提交 | 评审内容 |
| --- | --- | --- |
| [#1 整合 GPU 调度平台功能分支](https://github.com/lijiaming-boop/mini-ai-computing-platform/pull/1) | `a5a9255` | 核心实现、功能分支合并、并发验证和端到端结果。 |
| [#2 按当前实现更新架构与数据流文档](https://github.com/lijiaming-boop/mini-ai-computing-platform/pull/2) | `b157394` | 默认调度策略、GPU 卡号、事务语义、Kubernetes Job 流程和 `(2, 1)` 示例。 |
