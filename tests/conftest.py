import pytest
from fastapi.testclient import TestClient

from app.main import create_app


@pytest.fixture(autouse=True)
def isolate_database_config(monkeypatch):
    monkeypatch.delenv("PLATFORM_DATABASE_URL", raising=False)


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.delenv("GPU_SCHEDULING_POLICY", raising=False)
    with TestClient(create_app(tmp_path / "app.db")) as client:
        yield client


@pytest.fixture
def submit(client):
    def create(name, count):
        response = client.post("/api/tasks", json={"name": name, "gpu_count": count})
        assert response.status_code == 201, response.text
        return response.json()
    return create


@pytest.fixture
def full_cluster(submit):
    return submit("A", 4), submit("B", 2), submit("C", 1)
