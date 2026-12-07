def test_frontend_page_and_static_assets_served(client):
    index = client.get("/")
    assert index.status_code == 200
    assert "text/html" in index.headers["content-type"]
    html = index.text
    for expected in (
        'href="/static/styles.css"',
        'src="/static/scheduler-model.js"',
        'src="/static/app.js"',
        'id="submit-task"',
        "novalidate",
        'name="name"',
        'name="gpu_count"',
        'id="nodes"',
        'id="cluster-ring"',
        'id="cluster-timeline"',
        'id="queue-list"',
        'id="tasks"',
        'id="filter-node"',
        'id="filter-gpu"',
        'id="task-sort"',
        'id="auto-poll"',
        'id="poll-interval"',
        'id="feedback"',
        'id="read-error"',
        'id="task-detail-dialog"',
        'id="event-log"',
    ):
        assert expected in html

    css = client.get("/static/styles.css")
    assert css.status_code == 200
    assert "text/css" in css.headers["content-type"]
    assert ".gpu-slots" in css.text

    model_js = client.get("/static/scheduler-model.js")
    assert model_js.status_code == 200
    assert "javascript" in model_js.headers["content-type"]
    for expected in ("simulateSchedule", "explainQueued", "filterAndSortTasks"):
        assert expected in model_js.text

    js = client.get("/static/app.js")
    assert js.status_code == 200
    assert "javascript" in js.headers["content-type"]
    for expected in (
        "/api/overview",
        "/api/tasks",
        "/complete",
        "/cancel",
        "已排队，暂无单个节点有足够的空闲 GPU。",
        "422",
        "409",
        "404",
        "503",
    ):
        assert expected in js.text


def test_frontend_payload_variants_trigger_expected_backend_422(client):
    # Matches payloads constructed by app.js parseGpuInputForPayload()
    invalid_payloads = [
        ({"name": "   ", "gpu_count": 1}, "name"),
        ({"name": "missing-gpu"}, "gpu_count"),
        ({"name": "zero", "gpu_count": 0}, "gpu_count"),
        ({"name": "negative", "gpu_count": -2}, "gpu_count"),
        ({"name": "decimal", "gpu_count": 1.5}, "gpu_count"),
        ({"name": "decimal-zero", "gpu_count": "1.0"}, "gpu_count"),
        ({"name": "too-large", "gpu_count": 5}, "gpu_count"),
        ({"name": "non-numeric", "gpu_count": "abc"}, "gpu_count"),
    ]
    before = client.get("/api/overview").json()
    for payload, expected_field in invalid_payloads:
        resp = client.post("/api/tasks", json=payload)
        assert resp.status_code == 422, payload
        assert resp.json()["detail"][0]["loc"][-1] == expected_field
    assert client.get("/api/overview").json() == before
