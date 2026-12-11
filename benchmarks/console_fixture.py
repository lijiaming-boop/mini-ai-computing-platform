"""Serve the checkout's actual HTML and JS through Playwright routes using a fixed API snapshot."""
import os
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright


@contextmanager
def console(queued=0):
    static = Path.cwd() / "app" / "static"
    now = datetime.now(UTC).isoformat()
    tasks = []
    for index in range(6 + queued):
        running = index < 6
        tasks.append(dict(id=index + 1, name=f"job-{index+1}", gpu_count=1,
                          status="RUNNING" if running else "QUEUED", created_at=now,
                          started_at=now if running else None, finished_at=None,
                          node_id=("node-a" if index < 4 else "node-b") if running else None,
                          gpu_ids=[index if index < 4 else index - 4] if running else []))
    snapshot = dict(tasks=tasks, scheduling_policy="fair_backfill",
                    nodes=[dict(node_id=k, capacity=c, free=0, used=c, available_to_new=0)
                           for k, c in (("node-a", 4), ("node-b", 2))])
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.environ.get("BENCH_CHROME"))
        try:
            page = browser.new_page()
            errors = []
            page.on("pageerror", lambda exc: errors.append(str(exc)))
            def serve(route):
                path = urlsplit(route.request.url).path
                if path == "/api/overview":
                    route.fulfill(json=snapshot)
                elif path == "/":
                    route.fulfill(path=static / "index.html")
                elif path.startswith("/static/"):
                    route.fulfill(path=static / Path(path).name)
                else:
                    route.fulfill(status=404)
            page.route("https://console.test/**", serve)
            # The workload drives tick explicitly. Keep background timers out of the samples.
            page.add_init_script("window.setInterval = () => 0")
            page.goto("https://console.test/")
            page.wait_for_function("state.connected === true")
            page.evaluate("() => { els.autoPoll.checked = false; scheduleNextPoll(); }")
            print("chromium", browser.version)
            yield page
            assert not errors, errors
        finally:
            browser.close()
