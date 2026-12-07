import pytest
from fastapi.testclient import TestClient

from app.main import create_app


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.delenv("GPU_SCHEDULING_POLICY", raising=False)
    with TestClient(create_app(tmp_path / "app.db")) as client:
        yield client
