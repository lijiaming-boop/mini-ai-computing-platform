"""Replay SDK objects in memory. Includes view/observation CPU and an in-memory annotation update."""
from datetime import UTC, datetime
from statistics import median
from time import perf_counter

from kubernetes import client
from app.kubernetes_service import JobSettings, KubernetesTaskService, job_manifest, task_view
from app.models import TaskCreate

STAMP = datetime(2026, 1, 1, tzinfo=UTC)


def inputs(api, settings):
    body = job_manifest(settings, TaskCreate(name="benchmark", gpu_count=1), 1, None)
    body["metadata"].update(uid="uid-1", resourceVersion="1", creationTimestamp=STAMP.isoformat())
    class Response:
        def __init__(self, value):
            import json
            self.data = json.dumps(value)
    job = api.deserialize(Response(body), "V1Job")
    def pod(state, phase):
        body = {"metadata": {}, "spec": {"containers": [{"name": "workload"}], "nodeName": "gpu"},
                "status": {"phase": phase, "containerStatuses": [{"name": "workload", "ready": True,
                           "restartCount": 0, "image": "local", "imageID": "id", "state": state}]}}
        return api.deserialize(Response(body), "V1Pod")
    running = pod({"running": {"startedAt": STAMP.isoformat()}}, "Running")
    ended = pod({"terminated": {"startedAt": STAMP.isoformat(), "exitCode": 0}}, "Succeeded")
    return job, running, ended


def main():
    settings = JobSettings("bench", "local", [], None)
    with client.ApiClient() as api:
        service = KubernetesTaskService(api, settings)
        job, running, ended = inputs(api, settings)
        observed = getattr(service, "_observe", None)
        def observe(pods):
            return observed(job, pods)[1] if observed else task_view(job, pods)
        def patch(_name, _namespace, data, **kwargs):
            job.metadata.annotations.update(data["metadata"]["annotations"])
            return job
        service.batch.patch_namespaced_job = patch
        original = job.metadata.annotations.copy()
        timings = []
        for _ in range(5):
            finishing = retained = 0
            start = perf_counter()
            for _ in range(1000):
                job.metadata.annotations = original.copy()
                assert observe([running]).status == "RUNNING"
                finishing += observe([ended]).status == "FINISHING"
                retained += observe([]).started_at is not None
            timings.append(1000 * (perf_counter() - start))
        print(f"cycles=1000 rounds=5 finishing={finishing} retained={retained} median_round_ms={median(timings):.2f}")


if __name__ == "__main__":
    main()
