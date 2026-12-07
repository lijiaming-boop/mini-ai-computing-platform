import sqlite3
from contextlib import closing

import pytest
from fastapi.testclient import TestClient

from app import config
from app.main import create_app


@pytest.mark.parametrize("waiting_count", [1, 4])
def test_resume_original_queue_after_restart(tmp_path, monkeypatch, waiting_count):
    path = tmp_path / "cluster.sqlite3"
    monkeypatch.setenv("PLATFORM_DB_PATH", str(path))
    with TestClient(create_app()) as client:
        created = []
        for name, count in [("A", 4), ("B", 2), ("same", waiting_count), ("same", 4)]:
            response = client.post("/api/tasks", json={"name": name, "gpu_count": count})
            assert response.status_code == 201
            created.append(response.json())
        a, b, c, d = created
        before = client.get("/api/overview").json()
        assert [t["status"] for t in created] == ["RUNNING", "RUNNING", "QUEUED", "QUEUED"]

    with TestClient(create_app()) as restarted:
        assert restarted.get("/api/overview").json() == before
        complete = f"/api/tasks/{a['id']}/complete"
        finished = restarted.post(complete).json()
        assert finished["status"] == "COMPLETED"
        after = restarted.get("/api/overview").json()
        assert after["tasks"][:2] == [finished, b]
        replacement = after["tasks"][2]
        assert (replacement["id"], replacement["status"], replacement["node_id"]) == (
            c["id"], "RUNNING", "node-a",
        )
        assert after["tasks"][3] == d
        assert [n["free"] for n in after["nodes"]] == [4 - waiting_count, 0]
        assert restarted.post(complete).json() == finished
        assert restarted.get("/api/overview").json() == after
        cancel = f"/api/tasks/{c['id']}/cancel"
        canceled = restarted.post(cancel).json()
        assert canceled["status"] == "CANCELED" and canceled["node_id"] is None
        assert canceled["started_at"] == replacement["started_at"]
        snapshot = restarted.get("/api/overview").json()
        assert snapshot["tasks"][3]["node_id"] == "node-a"

    with TestClient(create_app()) as restarted:
        assert restarted.post(cancel).json() == canceled
        assert restarted.post(complete).json() == finished
        assert restarted.get("/api/overview").json() == snapshot


def test_default_reopens_day_one_database(tmp_path, monkeypatch):
    monkeypatch.delenv("PLATFORM_DB_PATH", raising=False)
    monkeypatch.setattr(config, "DATABASE_PATH", tmp_path / "platform.sqlite3")
    assert config.database_path() == tmp_path / "platform.sqlite3"
    with TestClient(create_app(tmp_path / "app.db")) as client:
        saved = client.post("/api/tasks", json={"name": "legacy", "gpu_count": 2}).json()
    # Restore the pre-idempotency schema before starting the newer application.
    with closing(sqlite3.connect(tmp_path / "app.db")) as db:
        db.execute("DROP INDEX tasks_submission")
        db.execute("ALTER TABLE tasks DROP COLUMN submission_key")
    with TestClient(create_app()) as client:
        assert client.get("/api/tasks").json() == [saved]
        payload = {"name": "new", "gpu_count": 4}
        headers = {"Idempotency-Key": "after-upgrade"}
        new = client.post("/api/tasks", json=payload, headers=headers).json()
    with TestClient(create_app()) as client:
        replay = client.post("/api/tasks", json=payload, headers=headers)
        assert replay.status_code == 201 and replay.json() == new
        assert client.get("/api/tasks").json() == [saved, new]
    assert not (tmp_path / "platform.sqlite3").exists()


def test_incompatible_database_is_preserved(tmp_path):
    path = tmp_path / "other.sqlite3"
    with closing(sqlite3.connect(path)) as db:
        db.execute("CREATE TABLE other (name TEXT)")
    original = path.read_bytes()
    with pytest.raises(RuntimeError, match="Cannot recover SQLite database"):
        with TestClient(create_app(path)):
            pass
    assert path.read_bytes() == original


def test_inconsistent_running_state_fails_startup(tmp_path):
    path = tmp_path / "inconsistent.sqlite3"
    with TestClient(create_app(path)) as client:
        client.post("/api/tasks", json={"name": "A", "gpu_count": 4}).raise_for_status()
    with closing(sqlite3.connect(path)) as db:
        db.execute("UPDATE tasks SET started_at = NULL")
        db.commit()
    with pytest.raises(RuntimeError, match="Missing start time"):
        with TestClient(create_app(path)):
            pass
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT status, started_at FROM tasks").fetchone() == ("RUNNING", None)
