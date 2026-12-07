import pytest


def test_fill_cluster_and_queue(client):
    created = []
    for name, count, status, node in [
        ("A", 4, "RUNNING", "node-a"),
        ("B", 2, "RUNNING", "node-b"),
        ("C", 1, "QUEUED", None),
    ]:
        response = client.post("/api/tasks", json={"name": name, "gpu_count": count})
        assert response.status_code == 201
        task = response.json()
        assert (task["status"], task["node_id"]) == (status, node)
        created.append(task)

    overview = client.get("/api/overview")
    assert overview.status_code == 200
    assert overview.json() == {
        "scheduling_policy": "fair_backfill",
        "tasks": created,
        "nodes": [
            {"node_id": "node-a", "capacity": 4, "used": 4, "free": 0, "available_to_new": 0},
            {"node_id": "node-b", "capacity": 2, "used": 2, "free": 0, "available_to_new": 0},
        ],
    }


@pytest.mark.parametrize("values, field", [
    ({"gpu_count": value}, "gpu_count") for value in (0, -1, 1.0, 1.5, 5, True, "1")
] + [({}, "gpu_count"), ({"name": "  ", "gpu_count": 2}, "name")])
def test_rejected_submission_explains_the_field_and_creates_no_task(client, values, field):
    before = client.get("/api/overview").json()
    response = client.post("/api/tasks", json={"name": "invalid", **values})
    assert response.status_code == 422
    assert response.json()["detail"][0]["loc"] == ["body", field]
    assert client.get("/api/overview").json() == before


@pytest.mark.parametrize("action, target, opposite", [
    ("complete", "COMPLETED", "cancel"), ("cancel", "CANCELED", "complete"),
])
def test_release_and_backfill_then_retry(client, submit, full_cluster, action, target, opposite):
    a, b, c = full_cluster
    d = submit("D", 3)
    url = f"/api/tasks/{a['id']}"
    response = client.post(f"{url}/{action}")
    assert response.status_code == 200
    finished = response.json()
    assert finished["status"] == target and finished["node_id"] is None
    assert finished["started_at"] == a["started_at"] and finished["finished_at"]
    snapshot = client.get("/api/overview").json()
    assert snapshot["tasks"][:2] == [finished, b]
    assert [(t["id"], t["status"], t["node_id"]) for t in snapshot["tasks"][2:]] == [
        (c["id"], "RUNNING", "node-a"), (d["id"], "RUNNING", "node-a"),
    ]
    assert [n["free"] for n in snapshot["nodes"]] == [0, 0]
    assert client.get("/api/tasks").json() == snapshot["tasks"]
    assert client.get("/api/nodes").json() == snapshot["nodes"]
    assert client.get(url).json() == finished
    retry = client.post(f"{url}/{action}")
    assert retry.status_code == 200 and retry.json() == finished
    assert client.post(f"{url}/{opposite}").status_code == 409
    assert client.get("/api/overview").json() == snapshot


def test_cancel_queued_task_and_retry(client, full_cluster):
    a, b, c = full_cluster
    url = f"/api/tasks/{c['id']}"
    before = client.get("/api/overview").json()
    assert client.post(f"{url}/complete").status_code == 409
    assert client.get("/api/overview").json() == before
    canceled = client.post(f"{url}/cancel").json()
    assert canceled["status"] == "CANCELED" and canceled["node_id"] is None
    assert canceled["started_at"] is None and canceled["finished_at"]
    assert client.post(f"{url}/cancel").json() == canceled
    assert client.post(f"{url}/complete").status_code == 409
    assert client.get("/api/overview").json() == {**before, "tasks": [a, b, canceled]}
    client.post(f"/api/tasks/{a['id']}/complete").raise_for_status()
    assert client.get(url).json() == canceled


def test_unknown_id_does_not_change_cluster(client, full_cluster):
    before = client.get("/api/overview").json()
    assert client.get("/api/tasks/999").status_code == 404
    for action in ("complete", "cancel"):
        assert client.post(f"/api/tasks/999/{action}").status_code == 404
    assert client.get("/api/overview").json() == before


def test_single_node_capacity_and_queue_bypass(client, submit):
    assert submit("one", 1)["node_id"] == "node-b"
    assert submit("two", 2)["node_id"] == "node-a"
    large = submit("large", 3)
    assert (large["status"], large["node_id"]) == ("QUEUED", None)
    small = submit("  small  ", 1)
    assert (small["node_id"], small["gpu_ids"]) == ("node-a", [3])
    overview = client.get("/api/overview").json()
    assert overview["tasks"][-2] == large
    assert overview["tasks"][-1]["name"] == "small"
    assert [node["free"] for node in overview["nodes"]] == [1, 1]
