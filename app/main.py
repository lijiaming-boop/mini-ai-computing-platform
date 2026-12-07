import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Request, Response
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from .api import register_api
from .config import APP_DIR, configured_database
from .kubernetes_service import JobSettings, KubernetesTaskService, cluster_client
from .scheduler import SchedulingPolicy
from .service import TaskService

STATIC_DIR = APP_DIR / "static"


def create_app(db_path: Path | None = None, *, policy: SchedulingPolicy | str | None = None) -> FastAPI:
    backend = "simulation" if db_path is not None else os.getenv("PLATFORM_BACKEND", "simulation")
    if backend not in ("simulation", "kubernetes"):
        raise ValueError("PLATFORM_BACKEND must be simulation or kubernetes")
    if backend == "simulation" and policy is None:
        policy = SchedulingPolicy(os.getenv("GPU_SCHEDULING_POLICY", SchedulingPolicy.FAIR_BACKFILL))

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        if backend == "kubernetes":
            settings = JobSettings.from_env()
            with cluster_client() as api:
                app.state.service = KubernetesTaskService(api, settings)
                logging.getLogger("uvicorn.error").info("Kubernetes Job namespace: %s", settings.namespace)
                yield
            return
        database = configured_database() if db_path is None else db_path.resolve()
        target = f"SQLite at {database}" if isinstance(database, Path) else "shared PostgreSQL"
        logging.getLogger("uvicorn.error").info("Task storage: %s", target)
        service = TaskService(database, SchedulingPolicy(policy))
        service.initialize()
        app.state.service = service
        yield

    app = FastAPI(title="Mini AI Computing Platform", lifespan=lifespan)
    register_api(app)
    app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")

    @app.get("/readyz", include_in_schema=False, status_code=204)
    def ready(request: Request) -> Response:
        if backend == "kubernetes":
            request.app.state.service.check_ready()
        return Response(status_code=204)

    @app.get("/", include_in_schema=False)
    def index() -> FileResponse:
        return FileResponse(STATIC_DIR / "index.html")

    return app


app = create_app()
