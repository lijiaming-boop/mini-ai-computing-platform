import os
import re
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from pathlib import Path
from threading import Barrier
from urllib.parse import parse_qsl, quote, urlencode, urlsplit, urlunsplit
from uuid import uuid4

import httpx
import psycopg
import pytest
from psycopg import sql

from app import storage


@pytest.fixture
def replicas(tmp_path):
    url = os.environ.get("TEST_DATABASE_URL")
    if not url:
        pytest.skip("Set TEST_DATABASE_URL to run two-process PostgreSQL tests")
    schema = "test_scheduler_" + uuid4().hex
    parts = urlsplit(url)
    params = dict(parse_qsl(parts.query))
    params["options"] = (params.get("options", "") + " -c search_path=" + schema).strip()
    params["application_name"] = schema
    scoped = urlunsplit(parts._replace(query=urlencode(params, quote_via=quote)))

    with ExitStack() as stack:
        admin = stack.enter_context(psycopg.connect(url, autocommit=True))
        admin.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
        stack.callback(admin.execute, sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))
        servers = []
        for index in range(2):
            log = tmp_path / f"replica-{index}.log"
            output = stack.enter_context(log.open("wb"))
            proc = subprocess.Popen(
                [sys.executable, "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", "0"],
                cwd=Path(__file__).resolve().parents[1],
                env={**os.environ, "PLATFORM_DATABASE_URL": scoped, "PYTHONIOENCODING": "utf-8"},
                stdout=output, stderr=subprocess.STDOUT,
            )
            stack.callback(proc.wait, timeout=10)
            stack.callback(proc.kill)
            servers.append((proc, log))

        clients = []
        for proc, log in servers:
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                logs = log.read_text(encoding="utf-8", errors="replace")
                match = re.search(r"Uvicorn running on (http://127\.0\.0\.1:\d+)", logs)
                if match:
                    clients.append(stack.enter_context(httpx.Client(base_url=match[1], trust_env=False)))
                    break
                assert proc.poll() is None, logs
                time.sleep(0.05)
            else:
                pytest.fail("Timed out waiting for replica startup")
        yield clients[0], clients[1], scoped


def race(first, second):
    barrier = Barrier(2)

    def send(request):
        barrier.wait(timeout=5)
        return request()

    with ThreadPoolExecutor(max_workers=2) as executor:
        futures = [executor.submit(send, request) for request in (first, second)]
        return [future.result(timeout=10) for future in futures]


def submit(client, name, count, key=None):
    response = client.post("/api/tasks", json={"name": name, "gpu_count": count},
                           headers={"Idempotency-Key": key} if key else {})
    response.raise_for_status()
    return response.json()


def test_replicas_share_capacity_and_apply_each_transition_once(replicas):
    first, second, _ = replicas
    a, duplicate = race(lambda: submit(first, "A", 3, "create-a"),
                        lambda: submit(second, "A", 3, "create-a"))
    assert a == duplicate
    submit(second, "B", 2)
    one, two = race(lambda: submit(first, "C", 1), lambda: submit(second, "D", 1))
    assert {one["status"], two["status"]} == {"RUNNING", "QUEUED"}
    assert one["id"] != two["id"]
    before = first.get("/api/overview").json()
    assert len(before["tasks"]) == 4 and [n["free"] for n in before["nodes"]] == [0, 0]

    url = f"/api/tasks/{a['id']}/cancel"
    responses = race(lambda: first.post(url), lambda: second.post(url))
    for response in responses:
        assert response.status_code == 200 and response.json()["status"] == "CANCELED"
    assert responses[0].json() == responses[1].json()
    assert submit(second, "A", 3, "create-a") == responses[0].json()
    conflict = first.post("/api/tasks", json={"name": "other", "gpu_count": 1},
                          headers={"Idempotency-Key": "create-a"})
    assert conflict.status_code == 409
    after = second.get("/api/overview").json()
    assert after == first.get("/api/overview").json()
    assert [n["free"] for n in after["nodes"]] == [2, 0]
    assert all(t["status"] == "RUNNING" and t["node_id"] == "node-a" for t in after["tasks"][2:])

    url = f"/api/tasks/{two['id']}"
    finish, cancel = race(lambda: first.post(url + "/complete"), lambda: second.post(url + "/cancel"))
    assert sorted([finish.status_code, cancel.status_code]) == [200, 409]
    assert first.get(url).json() == second.get(url).json()
    assert [n["free"] for n in first.get("/api/nodes").json()] == [3, 0]


def test_lost_database_session_rolls_back_release_and_backfill(replicas):
    first, second, dsn = replicas
    a = submit(first, "A", 4)
    submit(second, "B", 2)
    submit(first, "C", 1)
    before = second.get("/api/overview").json()
    cancel = f"/api/tasks/{a['id']}/cancel"
    # Stop the writer inside the replacement UPDATE, after A has been released.
    gate = int(uuid4().hex[:7], 16)
    with psycopg.connect(dsn, autocommit=True) as control:
        control.execute(f"""
            CREATE FUNCTION pause_backfill() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                PERFORM pg_advisory_xact_lock({gate});
                RETURN NEW;
            END $$""")
        control.execute("""CREATE TRIGGER pause BEFORE UPDATE ON tasks FOR EACH ROW
                           WHEN (NEW.status = 'RUNNING') EXECUTE FUNCTION pause_backfill()""")
        control.execute("SELECT pg_advisory_lock(%s)", (gate,))
        with ThreadPoolExecutor(max_workers=1) as executor:
            pending = executor.submit(first.post, cancel)
            deadline = time.monotonic() + 2.8
            while time.monotonic() < deadline:
                waiter = control.execute(
                    "SELECT pid FROM pg_locks JOIN pg_stat_activity USING (pid) "
                    "WHERE application_name=current_setting('application_name') "
                    "AND locktype='advisory' AND NOT granted AND objid=%s "
                    "AND database=(SELECT oid FROM pg_database WHERE datname=current_database())", (gate,)
                ).fetchone()
                if waiter:
                    break
                time.sleep(0.02)
            assert waiter, "writer did not reach backfill"
            assert second.get("/api/overview").json() == before
            assert control.execute("SELECT pg_terminate_backend(%s)", waiter).fetchone() == (True,)
            assert pending.result(timeout=5).status_code == 503
        assert second.get("/api/overview").json() == before
    second.post(cancel).raise_for_status()
    after = first.get("/api/overview").json()
    assert [(t["status"], t["node_id"]) for t in after["tasks"]] == [
        ("CANCELED", None), ("RUNNING", "node-b"), ("RUNNING", "node-a")
    ]
    assert [n["free"] for n in after["nodes"]] == [3, 0]


def test_lock_timeout_and_consistent_read_snapshot(replicas):
    first, second, dsn = replicas
    payload = {"name": "held", "gpu_count": 4}
    headers = {"Idempotency-Key": "after-timeout"}
    with psycopg.connect(dsn) as lock:
        lock.execute("SELECT pg_advisory_xact_lock(%s)", (storage.SCHEDULER_LOCK,))
        assert first.post("/api/tasks", json=payload, headers=headers).status_code == 503
        assert second.get("/api/tasks").json() == []
    created = second.post("/api/tasks", json=payload, headers=headers).json()
    with storage.transaction(dsn) as reader:
        assert [task.status for task in storage.tasks(reader)] == ["RUNNING"]
        first.post(f"/api/tasks/{created['id']}/complete").raise_for_status()
        assert [node.free for node in storage.nodes(reader)] == [0, 2]
    assert [n["free"] for n in second.get("/api/nodes").json()] == [4, 2]
