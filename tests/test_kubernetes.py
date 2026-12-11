import json
from collections import deque
from copy import deepcopy
from urllib.parse import urlsplit

import pytest
import urllib3
from fastapi.testclient import TestClient

from app.kubernetes_service import CANCEL, GPU, MANAGED, MANAGER, TASK_ID
from app.main import create_app

JOBS = "/apis/batch/v1/namespaces/mini-ai/jobs"
PODS = "/api/v1/namespaces/mini-ai/pods"
CREATED = "2026-01-01T00:00:00Z"
START = "2026-01-01T00:00:05Z"
END = "2026-01-01T00:00:15Z"
PAYLOAD = {"name": "训练", "gpu_count": 2}
KEY = {"Idempotency-Key": "train-a"}


@pytest.fixture
def cluster(tmp_path, monkeypatch):
    # Exercise the normal ASGI startup and the official SDK's wire format.
    config = tmp_path / "kubeconfig"
    config.write_text(
        json.dumps(
            {
                "apiVersion": "v1",
                "kind": "Config",
                "current-context": "test",
                "contexts": [{"name": "test", "context": {"cluster": "test", "user": "test"}}],
                "clusters": [{"name": "test", "cluster": {"server": "https://kube.invalid"}}],
                "users": [{"name": "test", "user": {"token": "test"}}],
            }
        )
    )
    monkeypatch.delenv("KUBERNETES_SERVICE_HOST", raising=False)
    monkeypatch.setenv("KUBECONFIG", str(config))
    monkeypatch.setenv("PLATFORM_BACKEND", "kubernetes")
    monkeypatch.setenv("PLATFORM_JOB_NAMESPACE", "mini-ai")
    monkeypatch.setenv("PLATFORM_KUBE_CONTEXT", "test")
    monkeypatch.setenv("PLATFORM_JOB_IMAGE", "test/training:v1")
    monkeypatch.setenv("PLATFORM_JOB_COMMAND", '["python","train.py"]')
    monkeypatch.setenv("PLATFORM_JOB_RUNTIME_CLASS", "nvidia")
    # A Kubernetes API replica must be able to run independently of SQL storage.
    monkeypatch.setenv("PLATFORM_DATABASE_URL", "unused")
    replies = deque()

    def expect(method, path, response, status=200):
        replies.append((method, path, response, status))

    def request(pool, method, url, **kwargs):
        expected_method, path, response, status = replies.popleft()
        assert (method, urlsplit(url).path) == (expected_method, path)
        assert kwargs["headers"]["authorization"] == "Bearer test"
        if callable(response):
            response = response(json.loads(kwargs["body"]), kwargs["headers"])
        return urllib3.HTTPResponse(body=json.dumps(response).encode(), status=status, headers={})

    monkeypatch.setattr(urllib3.PoolManager, "request", request)
    with TestClient(create_app()) as api:
        yield api, expect
    assert not replies


def submit(cluster):
    api, expect = cluster
    job = {}

    def create(body, headers):
        job.update(body)
        job["metadata"].update(uid="job-uid", resourceVersion="1", creationTimestamp=CREATED)
        return job

    expect("POST", JOBS, create, 201)
    response = api.post("/api/tasks", json=PAYLOAD, headers=KEY)
    assert response.status_code == 201, response.text
    return response.json(), job


def pod(job, phase, node=None):
    template = deepcopy(job["spec"]["template"])
    return {
        "metadata": {
            **template["metadata"],
            "ownerReferences": [
                {
                    "apiVersion": "batch/v1",
                    "kind": "Job",
                    "name": job["metadata"]["name"],
                    "uid": "job-uid",
                    "controller": True,
                }
            ],
        },
        "spec": {**template["spec"], "nodeName": node},
        "status": {"phase": phase},
    }


def test_submit_is_one_gpu_job_and_replays_across_replicas(cluster):
    api, expect = cluster
    task, job = submit(cluster)
    task_id = task["id"]
    assert 0 < task_id < 2**53 and task["job_name"] == f"mini-ai-{task_id}"
    assert task["status"] == "QUEUED" and task["node_id"] is None
    assert (job["apiVersion"], job["kind"]) == ("batch/v1", "Job")
    assert job["spec"]["parallelism"] == job["spec"]["completions"] == 1
    template = job["spec"]["template"]
    assert (
        template["metadata"]["labels"]
        == job["metadata"]["labels"]
        == {TASK_ID: str(task_id), MANAGED: MANAGER}
    )
    spec = template["spec"]
    assert spec["restartPolicy"] == "Never" and "nodeName" not in spec
    assert not spec["automountServiceAccountToken"] and spec["runtimeClassName"] == "nvidia"
    (workload,) = spec["containers"]
    assert (workload["image"], workload["command"]) == ("test/training:v1", ["python", "train.py"])
    assert workload["resources"] == {"requests": {GPU: "2"}, "limits": {GPU: "2"}}

    for name, expected_status in [("训练", 201), ("different", 409)]:
        expect("POST", JOBS, {}, 409)
        expect("GET", f"{JOBS}/{task['job_name']}", job)
        expect("GET", PODS, {"items": []})
        with TestClient(create_app()) as replica:
            response = replica.post("/api/tasks", json={**PAYLOAD, "name": name}, headers=KEY)
        assert response.status_code == expected_status
        if expected_status == 201:
            assert response.json() == task
    assert api.post("/api/tasks", json={**PAYLOAD, "gpu_count": 5}).status_code == 422


def test_overview_counts_bound_pods_in_other_namespaces_and_init_peak(cluster):
    api, expect = cluster
    task, job = submit(cluster)
    pending = pod(job, "Pending", "gpu-worker")
    pending["status"]["conditions"] = [{"type": "Ready", "status": "False"}]
    external = {
        "metadata": {"namespace": "another-team"},
        "spec": {
            "nodeName": "gpu-worker",
            "initContainers": [
                {"name": "sidecar", "restartPolicy": "Always", "resources": {"limits": {GPU: "1"}}},
                {"name": "init", "resources": {"requests": {GPU: "2"}}},
            ],
            "containers": [{"name": "trainer", "resources": {"requests": {GPU: "1"}}}],
        },
        "status": {"phase": "Running"},
    }
    expect(
        "GET",
        "/api/v1/pods",
        {"items": [pending, external, pod(job, "Succeeded", "gpu-worker"), pod(job, "Pending")]},
    )
    expect("GET", JOBS, {"items": [job]})
    expect(
        "GET",
        "/api/v1/nodes",
        {
            "items": [
                {"metadata": {"name": "gpu-worker"}, "status": {"allocatable": {GPU: "8"}}},
                {"metadata": {"name": "cpu-worker"}, "status": {"allocatable": {"cpu": "4"}}},
            ]
        },
    )
    overview = api.get("/api/overview").json()
    assert overview["backend"] == "kubernetes"
    assert overview["nodes"] == [{"node_id": "gpu-worker", "capacity": 8, "used": 5, "free": 3}]
    (waiting,) = overview["tasks"]
    assert (waiting["id"], waiting["status"], waiting["node_id"]) == (task["id"], "QUEUED", "gpu-worker")
    unscheduled = pod(job, "Pending")
    unscheduled["status"]["conditions"] = [
        {"type": "PodScheduled", "status": "False", "message": "Insufficient nvidia.com/gpu"}
    ]
    expect("GET", PODS, {"items": [unscheduled]})
    expect("GET", JOBS, {"items": [job]})
    assert api.get("/api/tasks").json()[0]["message"] == "Insufficient nvidia.com/gpu"


@pytest.mark.parametrize(("condition", "status"), [("Complete", "COMPLETED"), ("Failed", "FAILED")])
def test_real_job_outcome_controls_terminal_state(cluster, condition, status):
    api, expect = cluster
    task, job = submit(cluster)
    job["status"] = {"conditions": [{"type": condition, "status": "True", "lastTransitionTime": END}]}
    for action, code in [("", 200), ("/cancel", 409), ("/complete", 200 if condition == "Complete" else 409)]:
        expect("GET", f"{JOBS}/{task['job_name']}", job)
        expect("GET", PODS, {"items": []})
        response = api.request("POST" if action else "GET", f"/api/tasks/{task['id']}{action}")
        assert response.status_code == code
        if code == 200:
            assert (response.json()["status"], response.json()["node_id"]) == (status, None)
            assert response.json()["finished_at"]


def test_cancel_waits_for_controller_and_pods_and_rechecks_conflicts(cluster):
    api, expect = cluster
    task, job = submit(cluster)
    running = pod(job, "Running", "worker-23")
    running["status"]["containerStatuses"] = [
        {
            "name": "workload",
            "ready": True,
            "restartCount": 0,
            "image": "train",
            "imageID": "sha256:test",
            "state": {"running": {"startedAt": START}},
        }
    ]
    path = f"{JOBS}/{task['job_name']}"
    url = f"/api/tasks/{task['id']}"

    def read(pods):
        expect("GET", path, job)
        expect("GET", PODS, {"items": pods})

    def record_start(body, _headers):
        job["metadata"]["annotations"].update(body["metadata"]["annotations"])
        return job

    read([running])
    expect("PATCH", path, record_start)
    active = api.get(url).json()
    assert (active["status"], active["node_id"]) == ("RUNNING", "worker-23")
    read([running])
    assert api.post(url + "/complete").status_code == 409

    def suspend(body, headers):
        assert headers["Content-Type"] == "application/strategic-merge-patch+json"
        assert body["metadata"]["resourceVersion"] == job["metadata"]["resourceVersion"]
        assert body["spec"] == {"suspend": True}
        assert body["metadata"]["annotations"][CANCEL] == "true"
        job["spec"].update(body["spec"])
        job["metadata"]["annotations"].update(body["metadata"]["annotations"])
        return job

    read([running])
    expect("PATCH", path, {}, 409)
    read([running])
    expect("PATCH", path, suspend)
    expect("GET", PODS, {"items": [running]})
    assert api.post(url + "/cancel").json()["status"] == "CANCELING"
    job["status"] = {"conditions": [{"type": "Suspended", "status": "True", "lastTransitionTime": END}]}
    read([running])
    assert api.post(url + "/cancel").json()["status"] == "CANCELING"
    read([])
    canceled = api.post(url + "/cancel").json()
    assert canceled["status"] == "CANCELED" and canceled["node_id"] is None
    assert canceled["started_at"] == active["started_at"] and canceled["finished_at"]
    read([])
    assert api.post(url + "/cancel").json() == canceled


def test_foreign_job_is_untouched_and_cluster_errors_surface(cluster):
    api, expect = cluster
    namespace_path = "/api/v1/namespaces/mini-ai"
    namespace = {"metadata": {"name": "mini-ai"}}
    expect("GET", namespace_path, namespace)
    expect("GET", JOBS, {"items": []})
    expect("GET", "/api/v1/pods", {"items": []})
    expect("GET", "/api/v1/nodes", {"items": []})
    for _ in range(3):  # Job create, get and patch reviews
        expect(
            "POST", "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews",
            lambda body, _headers: {**body, "status": {"allowed": True}}, 201,
        )
    assert api.get("/readyz").status_code == 204
    expect("GET", namespace_path, namespace)
    expect("GET", JOBS, {}, 403)
    assert api.get("/readyz").status_code == 503
    expect("GET", JOBS + "/mini-ai-12", {"metadata": {"name": "mini-ai-12"}})
    assert api.post("/api/tasks/12/cancel").status_code == 404
    expect("GET", JOBS + "/mini-ai-12", {}, 404)
    assert api.get("/api/tasks/12").status_code == 404
    expect("GET", "/api/v1/pods", {}, 403)
    assert api.get("/api/nodes").status_code == 503
