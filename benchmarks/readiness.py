"""Issue concurrent ASGI probes against an isolated SQLite database."""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from math import ceil
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter

from fastapi.testclient import TestClient
from app.main import create_app


def main():
    with TemporaryDirectory() as folder:
        db = Path(folder) / "probe.db"
        with TestClient(create_app(db)) as api, ThreadPoolExecutor(max_workers=8) as pool:
            def probe(_):
                start = perf_counter()
                status = api.get("/readyz").status_code
                return status, 1000 * (perf_counter() - start)
            for scenario, count in (("available", 200), ("missing", 40)):
                if scenario == "missing":
                    db.rename(db.with_suffix(".saved"))
                start = perf_counter()
                results = list(pool.map(probe, range(count)))
                elapsed = perf_counter() - start
                p95 = sorted(ms for _, ms in results)[ceil(count*.95)-1]
                print(f"{scenario}: {dict(Counter(s for s, _ in results))} "
                      f"rps={count/elapsed:.1f} p95_ms={p95:.2f} file_exists={db.exists()}")


if __name__ == "__main__":
    main()
