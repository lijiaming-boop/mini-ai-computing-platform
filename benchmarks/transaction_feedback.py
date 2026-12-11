"""Run from the checkout under test with PYTHONPATH=. and the project dependencies."""
from concurrent.futures import ThreadPoolExecutor
from math import ceil
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter

from fastapi.testclient import TestClient
from app.main import create_app


def main():
    with TemporaryDirectory() as folder, TestClient(create_app(Path(folder) / "test.db")) as api:
        def submit(name):
            r = api.post("/api/tasks", json={"name": name, "gpu_count": 4})
            r.raise_for_status()
            return r.json()["id"]

        def finish(task_id):
            start = perf_counter()
            r = api.post(f"/api/tasks/{task_id}/complete")
            r.raise_for_status()
            return r.headers, (perf_counter() - start) * 1000

        active = submit("initial")
        matches = empty_replays = 0
        samples = []
        duration = 0
        with ThreadPoolExecutor(max_workers=8) as pool:
            for index in range(40):
                queued = submit(f"queued-{index}")
                start = perf_counter()
                batch = list(pool.map(finish, [active] * 8))
                duration += perf_counter() - start
                for headers, ms in batch:
                    previous = headers.get("Task-Previous-Status")
                    started = headers.get("Task-Started-Ids")
                    matches += previous == "RUNNING" and started == str(queued)
                    empty_replays += previous == "COMPLETED" and started == ""
                    samples.append(ms)
                assert api.get(f"/api/tasks/{queued}").json()["status"] == "RUNNING"
                active = queued
    print(f"requests={len(samples)} attributed={matches}/40 explicit_replays={empty_replays}/280 "
          f"rps={len(samples)/duration:.1f} p95_ms={sorted(samples)[ceil(.95*len(samples))-1]:.2f}")


if __name__ == "__main__":
    main()
