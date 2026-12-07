import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Barrier, Event

import pytest

from app import storage


def race(first, second):
    ready = Barrier(2)

    def run(operation):
        ready.wait(timeout=10)
        return operation()

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = [pool.submit(run, operation) for operation in (first, second)]
        return [result.result(timeout=10) for result in results]


def test_concurrent_submissions_for_last_gpu(client, submit):
    submit("A", 3)
    submit("B", 2)
    tasks = race(lambda: submit("one", 1), lambda: submit("two", 1))
    assert tasks[0]["id"] != tasks[1]["id"]
    assert sorted((t["status"], t["node_id"]) for t in tasks) == [
        ("QUEUED", None), ("RUNNING", "node-a"),
    ]
    assert [node["free"] for node in client.get("/api/nodes").json()] == [0, 0]


def test_concurrent_complete_and_cancel(client, full_cluster):
    a, _, c = full_cluster
    url = f"/api/tasks/{a['id']}"
    complete, cancel = race(lambda: client.post(f"{url}/complete"), lambda: client.post(f"{url}/cancel"))
    assert sorted([complete.status_code, cancel.status_code]) == [200, 409]
    winner = "COMPLETED" if complete.status_code == 200 else "CANCELED"
    assert client.get(url).json()["status"] == winner
    replacement = client.get(f"/api/tasks/{c['id']}").json()
    assert (replacement["status"], replacement["node_id"]) == ("RUNNING", "node-a")
    assert [node["free"] for node in client.get("/api/nodes").json()] == [3, 0]


def test_overview_keeps_snapshot_across_concurrent_release(client, full_cluster, monkeypatch):
    a, _, _ = full_cluster
    before = client.get("/api/overview").json()
    read_tasks = storage.tasks
    rows_read, write_done = Event(), Event()

    def pause_after_tasks(db):
        tasks = read_tasks(db)
        rows_read.set()
        assert write_done.wait(timeout=10)
        return tasks

    monkeypatch.setattr(storage, "tasks", pause_after_tasks)
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(client.get, "/api/overview")
        try:
            assert rows_read.wait(timeout=10)
            client.post(f"/api/tasks/{a['id']}/complete").raise_for_status()
        finally:
            write_done.set()
        assert pending.result(timeout=10).json() == before
    assert [n["free"] for n in client.get("/api/overview").json()["nodes"]] == [3, 0]


def test_failure_during_backfill_rolls_back_all_changes(client, submit, full_cluster, monkeypatch):
    a, _, _ = full_cluster
    last = submit("D", 3)
    before = client.get("/api/overview").json()
    allocate = storage.allocate

    def fail_second_allocation(db, task_id, node, gpu_ids):
        if task_id == last["id"]:
            raise RuntimeError("injected allocation failure")
        allocate(db, task_id, node, gpu_ids)

    url = f"/api/tasks/{a['id']}/complete"
    with monkeypatch.context() as patch:
        patch.setattr(storage, "allocate", fail_second_allocation)
        with pytest.raises(RuntimeError, match="injected allocation failure"):
            client.post(url)
    assert client.get("/api/overview").json() == before
    client.post(url).raise_for_status()
    assert [t["status"] for t in client.get("/api/tasks").json()] == [
        "COMPLETED", "RUNNING", "RUNNING", "RUNNING",
    ]


def test_write_lock_timeout_is_retryable(client, tmp_path, submit):
    with closing(sqlite3.connect(tmp_path / "app.db")) as lock:
        lock.execute("BEGIN IMMEDIATE")
        result = client.post("/api/tasks", json={"name": "A", "gpu_count": 4})
        assert result.status_code == 503
    assert client.get("/api/tasks").json() == []
    assert submit("A", 4)["status"] == "RUNNING"
