import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from .api import register_api
from .config import APP_DIR, DATABASE_PATH
from .scheduler import SchedulingPolicy
from .service import TaskService

STATIC_DIR = APP_DIR / "static"


def create_app(db_path: Path = DATABASE_PATH, *, policy: SchedulingPolicy | str | None = None) -> FastAPI:
    path = db_path.resolve()
    if policy is None:
        policy = os.environ.get("GPU_SCHEDULING_POLICY", SchedulingPolicy.FAIR_BACKFILL)
    service = TaskService(path, SchedulingPolicy(policy))

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        logging.getLogger("uvicorn.error").info("SQLite database: %s", path)
        service.initialize()
        yield

    app = FastAPI(title="Mini AI Computing Platform", lifespan=lifespan)
    register_api(app, service)
    app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")

    @app.get("/", include_in_schema=False)
    def index() -> FileResponse:
        return FileResponse(STATIC_DIR / "index.html")

    return app


app = create_app()
