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


def test_rejected_submission_explains_the_field_and_creates_no_task(client):
    response = client.post("/api/tasks", json={"name": "oversize", "gpu_count": 5})
    assert response.status_code == 422
    assert response.json()["detail"][0]["loc"] == ["body", "gpu_count"]
    assert client.get("/api/tasks").json() == []
