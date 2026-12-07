import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing

import pytest
from fastapi.testclient import TestClient

from app import storage
from app.main import create_app
from app.scheduler import SchedulingPolicy


def submit(client, cards):
    response = client.post("/api/tasks", json={"name": f"job-{cards}", "gpu_count": cards})
    assert response.status_code == 201
    return response.json()


def finish(client, task, action="complete"):
    response = client.post(f"/api/tasks/{task['id']}/{action}")
    assert response.status_code == 200
    return response.json()


def assert_allocations(overview):
    occupied = set()
    for task in overview["tasks"]:
        if task["status"] != "RUNNING":
            assert task["gpu_ids"] == [] and task["node_id"] is None
            continue
        assert len(task["gpu_ids"]) == task["gpu_count"]
        for slot in task["gpu_ids"]:
            pair = (task["node_id"], slot)
            assert pair not in occupied
            occupied.add(pair)
    for node in overview["nodes"]:
        slots = [slot for name, slot in occupied if name == node["node_id"]]
        assert all(0 <= slot < node["capacity"] for slot in slots)
        assert len(slots) == node["used"] == node["capacity"] - node["free"]
        assert 0 <= node["available_to_new"] <= node["free"]


@pytest.mark.parametrize(("policy", "available", "pair_status", "single_status"), [
    ("fifo", [0, 0], "QUEUED", "QUEUED"),
    ("greedy_backfill", [1, 2], "RUNNING", "RUNNING"),
    ("fair_backfill", [0, 2], "RUNNING", "QUEUED"),
])
def test_policy_selection_and_canceling_reserved_head(tmp_path, monkeypatch, policy, available, pair_status, single_status):
    monkeypatch.setenv("GPU_SCHEDULING_POLICY", policy)
    with TestClient(create_app(tmp_path / "api.db")) as client:
        submit(client, 3)
        head = submit(client, 4)
        snapshot = client.get("/api/overview").json()
        assert snapshot["scheduling_policy"] == policy
        assert [node["available_to_new"] for node in snapshot["nodes"]] == available
        pair = submit(client, 2)
        single = submit(client, 1)
        assert (pair["status"], single["status"]) == (pair_status, single_status)
        canceled = finish(client, head, "cancel")
        assert canceled["gpu_ids"] == [] and canceled["status"] == "CANCELED"
        assert finish(client, head, "cancel") == canceled
        snapshot = client.get("/api/overview").json()
        assert snapshot["tasks"][2]["gpu_ids"] == [0, 1]
        assert snapshot["tasks"][3]["gpu_ids"] == [3]
        assert_allocations(snapshot)


def test_invalid_policy_fails_at_startup(tmp_path, monkeypatch):
    monkeypatch.setenv("GPU_SCHEDULING_POLICY", "typo")
    with pytest.raises(ValueError, match="typo"):
        create_app(tmp_path / "unused.db")


def test_policy_change_on_restart_reconsiders_waiting_tasks(tmp_path):
    path = tmp_path / "restart.db"
    with TestClient(create_app(path, policy="fifo")) as client:
        anchor = submit(client, 3)
        large = submit(client, 4)
        assert submit(client, 2)["status"] == "QUEUED"
    with TestClient(create_app(path, policy="fair_backfill")) as client:
        snapshot = client.get("/api/overview").json()
        assert snapshot["tasks"][:2] == [anchor, large]
        assert snapshot["tasks"][2]["node_id"] == "node-b"
        assert submit(client, 1)["status"] == "QUEUED"
        finish(client, anchor)
        assert client.get(f"/api/tasks/{large['id']}").json()["gpu_ids"] == [0, 1, 2, 3]
        assert_allocations(client.get("/api/overview").json())


def test_fragmented_cards_are_reused_without_moving_running_tasks(tmp_path):
    path = tmp_path / "slots.db"
    with TestClient(create_app(path)) as client:
        submit(client, 2)  # Fill node-b.
        singles = [submit(client, 1) for _ in range(4)]
        finish(client, singles[0])
        finish(client, singles[2], "cancel")
        pair = submit(client, 2)
        assert (pair["node_id"], pair["gpu_ids"]) == ("node-a", [0, 2])
        before = client.get("/api/overview").json()
        assert before["tasks"][2] == singles[1]
        assert before["tasks"][4] == singles[3]
    with TestClient(create_app(path)) as client:
        assert client.get("/api/overview").json() == before
        assert_allocations(before)


def legacy_database(path, counts):
    with closing(sqlite3.connect(path)) as db, db:
        db.execute(storage.CREATE_TASKS)
        db.executemany(
            "INSERT INTO tasks (name, gpu_count, status, node_id, created_at, started_at) "
            "VALUES ('old', ?, 'RUNNING', 'node-a', 'created', 'started')",
            [(count,) for count in counts],
        )


def test_legacy_database_assigns_ids_to_existing_running_tasks_once(tmp_path):
    path = tmp_path / "legacy.db"
    legacy_database(path, [1, 3])
    with TestClient(create_app(path)) as client:
        tasks = client.get("/api/tasks").json()
        assert [(t["id"], t["gpu_ids"], t["started_at"]) for t in tasks] == [
            (1, [0], "started"), (2, [1, 2, 3], "started"),
        ]
        finish(client, tasks[0])
    with TestClient(create_app(path)) as client:
        assert client.get("/api/tasks/2").json() == tasks[1]
        assert_allocations(client.get("/api/overview").json())


def test_overcommitted_legacy_migration_is_atomic(tmp_path):
    path = tmp_path / "invalid-legacy.db"
    legacy_database(path, [3, 2])
    with pytest.raises(RuntimeError, match="exceed"):
        storage.initialize(path)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("PRAGMA user_version").fetchone() == (0,)
        assert db.execute("SELECT name FROM sqlite_schema WHERE name = 'gpu_allocations'").fetchone() is None
        assert db.execute("SELECT COUNT(*) FROM tasks WHERE status = 'RUNNING'").fetchone() == (2,)


def test_backfill_failure_rolls_back_release_and_slot_claims(client, monkeypatch):
    anchor = submit(client, 4)
    waiting = submit(client, 4)
    before = client.get("/api/overview").json()
    record = storage.record_gpu_ids

    def fail_after_record(*args):
        record(*args)
        raise RuntimeError("injected allocation failure")

    with monkeypatch.context() as patch:
        patch.setattr(storage, "record_gpu_ids", fail_after_record)
        with pytest.raises(RuntimeError, match="injected"):
            finish(client, anchor)
    assert client.get("/api/overview").json() == before
    finish(client, anchor)
    assert client.get(f"/api/tasks/{waiting['id']}").json()["gpu_ids"] == [0, 1, 2, 3]


@pytest.mark.parametrize("policy", SchedulingPolicy)
def test_concurrent_submissions_and_duplicate_releases(tmp_path, policy):
    with TestClient(create_app(tmp_path / "concurrent.db", policy=policy)) as client:
        with ThreadPoolExecutor(max_workers=6) as pool:
            list(pool.map(lambda _: submit(client, 1), range(18)))
            for _ in range(3):
                snapshot = client.get("/api/overview").json()
                assert_allocations(snapshot)
                running = [task for task in snapshot["tasks"] if task["status"] == "RUNNING"]
                assert len(running) == 6
                list(pool.map(lambda task: finish(client, task), running * 2))
        final = client.get("/api/overview").json()
        assert_allocations(final)
        assert len(final["tasks"]) == 18 and all(task["status"] == "COMPLETED" for task in final["tasks"])
