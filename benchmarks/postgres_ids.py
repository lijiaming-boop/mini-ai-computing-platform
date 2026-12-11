"""Set TEST_DATABASE_URL to a disposable PostgreSQL database. Only a generated schema is changed."""
import os
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from math import ceil
from time import perf_counter
from unittest.mock import patch
from urllib.parse import parse_qsl, quote, urlencode, urlsplit, urlunsplit
from uuid import uuid4

import psycopg
from psycopg import sql
from fastapi.testclient import TestClient
from app.main import create_app


def run(dsn):
    with patch.dict(os.environ, {"PLATFORM_DATABASE_URL": dsn, "PLATFORM_BACKEND": "simulation"}):
        with TestClient(create_app(), raise_server_exceptions=False) as api:
            def cycle(i):
                start = perf_counter()
                r = api.post("/api/tasks", json={"name": f"task-{i}", "gpu_count": 1})
                if r.status_code == 201:
                    end = api.post(f"/api/tasks/{r.json()['id']}/cancel")
                    end.raise_for_status()
                return r, 1000 * (perf_counter() - start)
            with ThreadPoolExecutor(max_workers=4) as pool:
                start = perf_counter()
                normal = list(pool.map(cycle, range(80)))
                duration = perf_counter() - start
                assert all(r.status_code == 201 for r, _ in normal)
                print(f"ordinary cycles=80 requests=160 rps={160/duration:.1f} "
                      f"cycle_p95_ms={sorted(ms for _, ms in normal)[ceil(.95*80)-1]:.2f}")
                future = (datetime.now(UTC) + timedelta(hours=1)).isoformat()
                with psycopg.connect(dsn, autocommit=True) as db:
                    req = api.post("/api/tasks", json={"name": "legacy-clock", "gpu_count": 1})
                    req.raise_for_status()
                    task_id = req.json()["id"]
                    db.execute("UPDATE tasks SET created_at=%s, started_at=%s WHERE id=%s", (future, future, task_id))
                    end = api.post(f"/api/tasks/{task_id}/complete")
                    end.raise_for_status()
                    print("monotonic_after_legacy_clock:", end.json()["finished_at"] >= future)
                    db.execute("SELECT setval(pg_get_serial_sequence('tasks','id'), %s)", (2**53,))
                high = list(pool.map(cycle, range(32)))
                exact = {r.json()["id"] for r, _ in high if r.status_code == 201 and isinstance(r.json()["id"], str)}
                print("large_id_statuses:", dict(Counter(r.status_code for r, _ in high)),
                      "distinct_exact_strings:", len(exact))


def main():
    url = os.environ["TEST_DATABASE_URL"]
    schema = "bench_" + uuid4().hex
    parts = urlsplit(url)
    query = dict(parse_qsl(parts.query))
    query["options"] = query.get("options", "") + " -c search_path=" + schema
    scoped = urlunsplit(parts._replace(query=urlencode(query, quote_via=quote)))
    with psycopg.connect(url, autocommit=True) as admin:
        admin.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
        try:
            run(scoped)
        finally:
            admin.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))


if __name__ == "__main__":
    main()
