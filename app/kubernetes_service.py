import hashlib
import json
import os
import secrets
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import datetime

from kubernetes import client, config
from kubernetes.client.exceptions import ApiException
from kubernetes.utils.quantity import parse_quantity

from .models import ClusterOverview, ClusterTask, Node, TaskCreate, TaskStatus
from .service import InvalidTransition, SubmissionConflict, TaskNotFound

GPU = "nvidia.com/gpu"
MANAGED = "app.kubernetes.io/managed-by"
MANAGER = "mini-ai-platform"
SELECTOR = f"{MANAGED}={MANAGER}"
PREFIX = "mini-ai.platform/"
TASK_ID = PREFIX + "task-id"
TASK_NAME = PREFIX + "task-name"
SUBMISSION = PREFIX + "submission-hash"
STARTED = PREFIX + "started-at"
CANCEL = PREFIX + "cancel-requested"
TIMEOUT = (3, 10)
ENDED = {"Succeeded", "Failed"}


@dataclass(frozen=True)
class JobSettings:
    namespace: str
    image: str
    command: list[str]
    runtime_class: str | None

    @classmethod
    def from_env(cls):
        command = json.loads(os.getenv("PLATFORM_JOB_COMMAND", '["nvidia-smi","-L"]'))
        if not isinstance(command, list) or not all(isinstance(arg, str) for arg in command):
            raise ValueError("PLATFORM_JOB_COMMAND must be a JSON array of strings")
        return cls(
            os.getenv("PLATFORM_JOB_NAMESPACE", "mini-ai"),
            os.getenv("PLATFORM_JOB_IMAGE", "nvidia/cuda:12.4.1-base-ubuntu22.04"),
            command,
            os.getenv("PLATFORM_JOB_RUNTIME_CLASS") or None,
        )


def cluster_client() -> client.ApiClient:
    configuration = client.Configuration()
    if os.getenv("KUBERNETES_SERVICE_HOST"):
        config.load_incluster_config(client_configuration=configuration)
    else:
        config.load_kube_config(
            config_file=os.getenv("KUBECONFIG"),
            context=os.getenv("PLATFORM_KUBE_CONTEXT"),
            client_configuration=configuration,
            persist_config=False,
        )
    return client.ApiClient(configuration)


def job_manifest(settings: JobSettings, request: TaskCreate, task_id: int, digest: str | None) -> dict:
    labels = {MANAGED: MANAGER, TASK_ID: str(task_id)}
    annotations = {TASK_NAME: request.name}
    if digest:
        annotations[SUBMISSION] = digest
    resources = {GPU: str(request.gpu_count)}
    container = {
        "name": "workload",
        "image": settings.image,
        "resources": {"requests": resources, "limits": resources},
        "env": [
            {"name": "PLATFORM_TASK_ID", "value": str(task_id)},
            {
                "name": "PLATFORM_TASK_NAME",
                "valueFrom": {"fieldRef": {"fieldPath": f"metadata.annotations['{TASK_NAME}']"}},
            },
        ],
        "securityContext": {"allowPrivilegeEscalation": False, "capabilities": {"drop": ["ALL"]}},
    }
    if settings.command:
        container["command"] = settings.command
    pod = {
        "restartPolicy": "Never",
        "automountServiceAccountToken": False,
        "containers": [container],
        "securityContext": {
            "seccompProfile": {"type": "RuntimeDefault"},
            "runAsNonRoot": True,
            "runAsUser": 10001,
        },
        "tolerations": [{"key": GPU, "operator": "Exists", "effect": "NoSchedule"}],
    }
    if settings.runtime_class:
        pod["runtimeClassName"] = settings.runtime_class
    return {
        "apiVersion": "batch/v1",
        "kind": "Job",
        "metadata": {
            "name": f"mini-ai-{task_id}",
            "namespace": settings.namespace,
            "labels": labels,
            "annotations": annotations,
        },
        "spec": {
            "completions": 1,
            "parallelism": 1,
            "backoffLimit": 0,
            "template": {
                "metadata": {"labels": labels, "annotations": {TASK_NAME: request.name}},
                "spec": pod,
            },
        },
    }


def container_gpus(container: client.V1Container) -> int:
    resources = container.resources
    if not resources:
        return 0
    value = (resources.requests or {}).get(GPU, (resources.limits or {}).get(GPU, "0"))
    return int(parse_quantity(value))


def pod_gpus(pod: client.V1Pod) -> int:
    # Restartable init containers keep their reservation as subsequent containers start.
    sidecars = peak = 0
    for container in pod.spec.init_containers or []:
        count = container_gpus(container)
        peak = max(peak, sidecars + count)
        if container.restart_policy == "Always":
            sidecars += count
    steady = sidecars + sum(container_gpus(c) for c in pod.spec.containers)
    return max(steady, peak) + int(parse_quantity((pod.spec.overhead or {}).get(GPU, "0")))


def node_inventory(nodes: list[client.V1Node], pods: list[client.V1Pod]) -> list[Node]:
    used = Counter()
    for pod in pods:
        if pod.spec.node_name and pod.status.phase not in ENDED:
            used[pod.spec.node_name] += pod_gpus(pod)
    result = []
    for node in nodes:
        name = node.metadata.name
        allocatable = node.status.allocatable if node.status else {}
        capacity = int(parse_quantity((allocatable or {}).get(GPU, "0")))
        if capacity or used[name]:
            result.append(
                Node(node_id=name, capacity=capacity, used=used[name], free=max(0, capacity - used[name]))
            )
    return sorted(result, key=lambda n: n.node_id)


def iso(value: datetime | None) -> str | None:
    return value.isoformat() if value else None


def true_conditions(job: client.V1Job) -> dict:
    conditions = job.status.conditions if job.status else []
    return {c.type: c for c in conditions or [] if c.status == "True"}


def pending_message(pod: client.V1Pod) -> str:
    for c in pod.status.conditions or []:
        if c.type == "PodScheduled" and c.status == "False":
            return c.message or c.reason or "等待调度"
    for c in (pod.status.init_container_statuses or []) + (pod.status.container_statuses or []):
        if c.state and c.state.waiting:
            return c.state.waiting.message or c.state.waiting.reason or "容器正在启动"
    return pod.status.message or "等待 Pod 启动"


def task_view(job: client.V1Job, pods: list[client.V1Pod]) -> ClusterTask:
    annotations = job.metadata.annotations
    conditions = true_conditions(job)
    live = [p for p in pods if p.status.phase not in ENDED]
    running = None
    waiting = None
    first_start = None
    for p in pods:
        state = next((c.state for c in p.status.container_statuses or [] if c.name == "workload"), None)
        observed = state and (state.running or state.terminated)
        if observed and observed.started_at and (first_start is None or observed.started_at < first_start):
            first_start = observed.started_at
        if state and state.running and p.status.phase == "Running":
            running = p
        elif p.status.phase not in ENDED and not (state and state.terminated):
            waiting = waiting or p
    active_workload = running or waiting
    pod = active_workload or next(iter(live), None)
    node = pod.spec.node_name if pod else None
    started = annotations.get(STARTED) or iso(first_start)
    finished = message = None
    terminal = conditions.get("Complete") or conditions.get("Failed")
    if terminal:
        status = TaskStatus.COMPLETED if terminal.type == "Complete" else TaskStatus.FAILED
        finished = iso(terminal.last_transition_time)
        message = terminal.message or terminal.reason
        node = None
    elif annotations.get(CANCEL) == "true":
        suspended = conditions.get("Suspended")
        if suspended and not live and not job.status.active and not job.status.terminating:
            status = TaskStatus.CANCELED
            finished = iso(suspended.last_transition_time)
        else:
            status = TaskStatus.CANCELING
            message = "等待 Job 控制器停止 Pod"
    elif {"SuccessCriteriaMet", "FailureTarget"} & conditions.keys() or (
        not active_workload and (pods or started or (job.status and (job.status.succeeded or job.status.failed)))
    ):
        status = TaskStatus.FINISHING
        message = "等待 Job 控制器确认执行结果"
    elif running:
        status = TaskStatus.RUNNING
    else:
        status = TaskStatus.QUEUED
        message = pending_message(pod) if pod else "等待 Job 控制器更新状态"
    workload = next(c for c in job.spec.template.spec.containers if c.name == "workload")
    return ClusterTask(
        id=int(job.metadata.labels[TASK_ID]),
        name=annotations[TASK_NAME],
        gpu_count=container_gpus(workload),
        job_name=job.metadata.name,
        status=status,
        message=message,
        node_id=node,
        created_at=iso(job.metadata.creation_timestamp),
        started_at=started,
        finished_at=finished,
    )


def group_job_pods(pods: list[client.V1Pod]) -> dict[str, list[client.V1Pod]]:
    by_uid = defaultdict(list)
    for pod in pods:
        for owner in pod.metadata.owner_references or []:
            if owner.controller and owner.kind == "Job":
                by_uid[owner.uid].append(pod)
    return by_uid


class KubernetesTaskService:
    def __init__(self, api: client.ApiClient, settings: JobSettings):
        self.batch = client.BatchV1Api(api)
        self.core = client.CoreV1Api(api)
        self.authorization = client.AuthorizationV1Api(api)
        self.settings = settings
        self.namespace = settings.namespace

    def check_ready(self) -> None:
        namespace = self.core.read_namespace(self.namespace, _request_timeout=TIMEOUT)
        if namespace.metadata.deletion_timestamp is not None:
            raise ApiException(status=503, reason="Job namespace is terminating")
        self.batch.list_namespaced_job(
            self.namespace, limit=1, label_selector=SELECTOR, _request_timeout=TIMEOUT
        )
        self.core.list_pod_for_all_namespaces(limit=1, _request_timeout=TIMEOUT)
        self.core.list_node(limit=1, _request_timeout=TIMEOUT)
        for verb in ("create", "get", "patch"):
            review = self.authorization.create_self_subject_access_review(
                {
                    "apiVersion": "authorization.k8s.io/v1",
                    "kind": "SelfSubjectAccessReview",
                    "spec": {"resourceAttributes": {
                        "namespace": self.namespace, "group": "batch", "resource": "jobs", "verb": verb,
                    }},
                },
                _request_timeout=TIMEOUT,
            )
            if not review.status.allowed:
                raise ApiException(status=403, reason=f"Cannot {verb} Jobs in {self.namespace}")

    def _read_job(self, task_id: int) -> client.V1Job:
        try:
            job = self.batch.read_namespaced_job(
                f"mini-ai-{task_id}", self.namespace, _request_timeout=TIMEOUT
            )
        except ApiException as exc:
            if exc.status != 404:
                raise
        else:
            labels = job.metadata.labels or {}
            if labels.get(MANAGED) == MANAGER and labels.get(TASK_ID) == str(task_id):
                return job
        raise TaskNotFound(f"任务 #{task_id} 不存在。")

    def _namespace_pods(self) -> list[client.V1Pod]:
        return self.core.list_namespaced_pod(self.namespace, _request_timeout=TIMEOUT).items

    def _pods(self, job: client.V1Job) -> list[client.V1Pod]:
        return group_job_pods(self._namespace_pods()).get(job.metadata.uid, [])

    def _observe(self, job: client.V1Job, pods: list[client.V1Pod]) -> tuple[client.V1Job, ClusterTask]:
        task = task_view(job, pods)
        if not task.started_at or STARTED in job.metadata.annotations:
            return job, task
        uid = job.metadata.uid
        for attempt in range(3):
            patch = {
                "metadata": {
                    "resourceVersion": job.metadata.resource_version,
                    "annotations": {STARTED: task.started_at},
                },
            }
            try:
                job = self.batch.patch_namespaced_job(
                    job.metadata.name, self.namespace, patch, _request_timeout=TIMEOUT
                )
                break
            except ApiException as exc:
                if exc.status != 409 or attempt == 2:
                    raise
            job = self._read_job(task.id)
            if job.metadata.uid != uid:
                raise TaskNotFound(f"任务 #{task.id} 已被替换。")
            if STARTED in job.metadata.annotations:
                break
        return job, task_view(job, pods)

    def submit(self, request: TaskCreate, key: str | None = None) -> ClusterTask:
        digest = hashlib.sha256(key.encode()).hexdigest() if key else None
        # Keep numeric IDs exactly representable in the browser. The full hash detects collisions.
        task_id = (int(digest[:13], 16) if digest else secrets.randbits(52)) + 1
        manifest = job_manifest(self.settings, request, task_id, digest)
        try:
            job = self.batch.create_namespaced_job(self.namespace, manifest, _request_timeout=TIMEOUT)
        except ApiException as exc:
            if exc.status != 409:
                raise
            try:
                job = self._read_job(task_id)
            except TaskNotFound as missing:
                raise SubmissionConflict("Job 名称已被占用，请更换提交键。") from missing
            job, existing = self._observe(job, self._pods(job))
            if (
                not digest
                or job.metadata.annotations.get(SUBMISSION) != digest
                or (existing.name, existing.gpu_count) != (request.name, request.gpu_count)
            ):
                raise SubmissionConflict("提交键或 Job 名称已用于其他任务。") from exc
            return existing
        return task_view(job, [])

    def task(self, task_id: int) -> ClusterTask:
        job = self._read_job(task_id)
        _, task = self._observe(job, self._pods(job))
        return task

    def _tasks(self, pods: list[client.V1Pod]) -> list[ClusterTask]:
        by_uid = group_job_pods(pods)
        jobs = self.batch.list_namespaced_job(
            self.namespace, label_selector=SELECTOR, _request_timeout=TIMEOUT
        )
        tasks = [self._observe(job, by_uid.get(job.metadata.uid, []))[1] for job in jobs.items]
        return sorted(tasks, key=lambda t: (t.created_at, t.id))

    def tasks(self) -> list[ClusterTask]:
        return self._tasks(self._namespace_pods())

    def _nodes(self, pods: list[client.V1Pod]) -> list[Node]:
        return node_inventory(self.core.list_node(_request_timeout=TIMEOUT).items, pods)

    def nodes(self) -> list[Node]:
        return self._nodes(self.core.list_pod_for_all_namespaces(_request_timeout=TIMEOUT).items)

    def overview(self) -> ClusterOverview:
        pods = self.core.list_pod_for_all_namespaces(_request_timeout=TIMEOUT).items
        return ClusterOverview(backend="kubernetes", tasks=self._tasks(pods), nodes=self._nodes(pods))

    def finish(self, task_id: int, *, cancel: bool) -> ClusterTask:
        # Retry a stale resourceVersion against the latest Job, including its terminal conditions.
        for _ in range(3):
            job = self._read_job(task_id)
            job, current = self._observe(job, self._pods(job))
            if not cancel:
                if current.status == TaskStatus.COMPLETED:
                    return current
                raise InvalidTransition("集群任务由 Job 控制器确认完成。")
            if current.status in (TaskStatus.CANCELING, TaskStatus.CANCELED):
                return current
            if current.status in (TaskStatus.COMPLETED, TaskStatus.FAILED, TaskStatus.FINISHING):
                raise InvalidTransition(f"任务 #{task_id} 已结束或正在结束。")
            patch = {
                "metadata": {"resourceVersion": job.metadata.resource_version, "annotations": {CANCEL: "true"}},
                "spec": {"suspend": True},
            }
            try:
                updated = self.batch.patch_namespaced_job(
                    job.metadata.name, self.namespace, patch, _request_timeout=TIMEOUT
                )
            except ApiException as exc:
                if exc.status == 404:
                    raise TaskNotFound(f"任务 #{task_id} 不存在。") from exc
                if exc.status != 409:
                    raise
                continue
            _, current = self._observe(updated, self._pods(updated))
            return current
        raise InvalidTransition("Job 状态正在变化，请重试取消操作。")
