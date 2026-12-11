# 部署到 Kubernetes 并验证 GPU 分配

平台通过 Kubernetes Python 客户端在指定命名空间创建 Job。每个任务的 Pod 在一个节点上申请 1–4 张整卡，容器的 `resources.requests["nvidia.com/gpu"]` 和 `resources.limits["nvidia.com/gpu"]` 都取自提交的 `gpu_count`。调度器选择节点，kubelet 通过设备插件分配设备。节点需要具备 NVIDIA 驱动、容器运行时 GPU 支持和上报该资源的设备插件。整卡独占依赖设备插件采用独占配置。[Kubernetes GPU 调度](https://kubernetes.io/docs/tasks/manage-gpus/scheduling-gpus/)

## 部署

1. 选择目标 kubectl context，查看节点上报的可分配 GPU。部署账户需要能创建命名空间和随附的 RBAC 资源。

   ```bash
   kubectl config current-context
   kubectl get nodes -o custom-columns='NODE:.metadata.name,GPU:.status.allocatable.nvidia\.com/gpu'
   ```

2. 从仓库根目录构建 API 镜像。多节点集群使用所有节点可拉取的仓库，将下例的仓库和标签替换为实际值，并将同一仓库、标签填入 `deploy/kubernetes/kustomization.yaml` 的 `images`。使用本地集群时，也可以构建为清单默认的 `mini-ai-platform:dev` 并导入各节点。

   ```bash
   docker build -t registry.example.com/team/mini-ai-platform:v1 .
   docker push registry.example.com/team/mini-ai-platform:v1
   ```

3. 检查渲染结果，再由目标集群执行校验和部署。服务默认在 `mini-ai` 命名空间内提供 HTTP 接口。页面和 API 无应用层登录，示例使用本机端口转发。

   ```bash
   kubectl kustomize deploy/kubernetes
   kubectl apply -f deploy/kubernetes/namespace.yaml
   kubectl apply -k deploy/kubernetes --dry-run=server
   kubectl apply -k deploy/kubernetes
   kubectl -n mini-ai rollout status deployment/mini-ai-api
   kubectl -n mini-ai port-forward svc/mini-ai-api 8000:8000
   ```

打开 [GPU 控制台](http://127.0.0.1:8000/)。API Pod 使用自己的 ServiceAccount，Job 写权限仅在任务命名空间授予。统计整台节点的 GPU 申请量需要列出全局的 Node 和 Pod。任务容器独立运行，关闭 ServiceAccount 令牌自动挂载。

`/readyz` 按名称读取任务命名空间，命名空间不存在或正在删除时返回 503。它还分别查询该命名空间的 Job 和集群范围的 Pod、Node，每次最多读取一条，并通过 `SelfSubjectAccessReview` 确认当前身份对任务命名空间中的 Job 具有 `create`、`get` 和 `patch` 权限。全部检查通过后返回 204。自定义任务命名空间时，将 ClusterRole 中 `namespaces` 规则的 `resourceNames` 改为目标名称。

## 验收一张 GPU

端口转发运行时，在另一 PowerShell 终端提交一张卡的任务。返回的 `id` 可用于查询 API，`job_name` 可直接用于查询 Kubernetes。

```powershell
$task = Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8000/api/tasks -ContentType application/json -Body '{"name":"gpu-check","gpu_count":1}'
$job = $task.job_name
kubectl -n mini-ai get job $job -o yaml
kubectl -n mini-ai get pods -l "batch.kubernetes.io/job-name=$job" -o wide
kubectl -n mini-ai wait --for=condition=complete "job/$job" --timeout=180s
kubectl -n mini-ai logs "job/$job" -c workload
Invoke-RestMethod "http://127.0.0.1:8000/api/tasks/$($task.id)"
```

默认工作负载列出 GPU 后退出。核对 Job 的 GPU 申请、Pod 的实际节点、日志中的设备和 API 返回的 `COMPLETED`。没有空闲 GPU 时，Pod 会等待调度；用上述标签定位 Pod，再用 `kubectl -n mini-ai describe pod <pod-name>` 查看调度条件和 Events。若 Pod 尚未创建，查看 `kubectl -n mini-ai describe job <job-name>`。已绑定 Pod 的等待原因也可能是镜像拉取或容器启动。独立验证集群 GPU 配置时可查看[单卡 Job YAML](../examples/kubernetes/gpu-job.yaml)。

## 工作负载与连接配置

| 环境变量 | 集群模式的行为 |
| --- | --- |
| `PLATFORM_BACKEND` | 部署清单设为 `kubernetes`。开发机默认为 `simulation`。 |
| `PLATFORM_JOB_NAMESPACE` | Job 的命名空间，默认为 `mini-ai`。部署清单通过 Downward API 读取 API Pod 的命名空间。 |
| `PLATFORM_JOB_IMAGE` | 执行任务的镜像，默认为 `nvidia/cuda:12.4.1-base-ubuntu22.04`。可替换为训练镜像，工作负载以 UID 10001 运行。 |
| `PLATFORM_JOB_COMMAND` | JSON 字符串数组，默认为 `["nvidia-smi","-L"]`。例如 `["python","/opt/train.py"]`，传 `[]` 使用镜像入口。任务进程可读取 `PLATFORM_TASK_ID` 和 `PLATFORM_TASK_NAME`。 |
| `PLATFORM_JOB_RUNTIME_CLASS` | GPU 运行时需要显式选择时，填入集群中已有的 RuntimeClass 名称。 |
| `KUBECONFIG`、`PLATFORM_KUBE_CONTEXT` | 从集群外运行 API 时，读取 kubeconfig 和指定 context；省略后者使用当前 context。集群内使用 ServiceAccount。 |

如需从本机连集群调试，先安装仓库依赖，在 PowerShell 设置 `$env:PLATFORM_BACKEND = "kubernetes"` 和上述连接参数，然后运行 `python -m uvicorn app.main:app --port 8000`。目标命名空间需已存在，当前身份需要清单中对应的权限。

## 状态、资源和历史

| API 状态 | 集群中的依据 |
| --- | --- |
| `QUEUED` | 等待创建 Pod、调度或启动。Pod 已绑定时会显示节点，并计入 GPU 占用量。 |
| `RUNNING` | 任务容器已进入运行态，节点取自 Pod 的 `spec.nodeName`。 |
| `FINISHING` | Job 已进入成功或失败收尾阶段，或工作负载已退出且没有正在运行或等待启动的替代 Pod。日志边车仍运行时也可进入此状态。页面停止累计排队时间和排队需求，结束时间在控制器确认终态后填写。 |
| `COMPLETED` / `FAILED` | Job 出现 `Complete=True` / `Failed=True`。容器自行退出，平台页面自动更新。 |
| `CANCELING` / `CANCELED` | 取消接口用 `resourceVersion` 更新 Job 的 `spec.suspend`。控制器确认挂起且活动 Pod 退出后，显示已取消。 |

节点容量取自 `status.allocatable`，已用量包含所有命名空间中已绑定且未终止的 Pod，包含初始化容器和可重启边车的有效申请量。页面每两秒查询一次；Job、Pod 和 Node 由不同 API 请求读取，各视图可能短暂存在时间差。实际选卡和硬件利用率可通过工作负载日志与监控系统检查。

两个 API 副本从同一命名空间读取 Job。提供 `Idempotency-Key` 时，重复提交映射到同一个 Job 名称，参数冲突返回 HTTP 409。Job 保留期间可跨应用重启查询历史和重试提交。集群管理员删除 Job 后，其任务历史和对应提交键也随之移除。原模拟库中的历史仍可在模拟模式中查询，切换后新提交的任务才会创建 Job。[Kubernetes Job 生命周期](https://kubernetes.io/docs/concepts/workloads/controllers/job/)

任务列表、详情和总览均通过 Pod 的控制器属主 UID 关联 Job。平台首次从 Pod 读到工作负载容器的实际启动时间时，会将其保存到 Job 注解 `mini-ai.platform/started-at`。此后清理该 Pod 或重启 API 副本，仍可从 Job 读取启动时间。如果在平台首次读取前就清理了 Pod，启动时间显示为空。
