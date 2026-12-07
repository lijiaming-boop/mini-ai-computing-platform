import logging
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from .api import register_api
from .config import APP_DIR, database_path
from .service import TaskService
from .storage import initialize

STATIC_DIR = APP_DIR / "static"


def create_app(db_path: Path | None = None) -> FastAPI:
    path = database_path() if db_path is None else db_path.resolve()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        logging.getLogger("uvicorn.error").info("SQLite database: %s", path)
        initialize(path)
        yield

    app = FastAPI(title="Mini AI Computing Platform", lifespan=lifespan)
    register_api(app, TaskService(path))
    app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")

    @app.get("/", include_in_schema=False)
    def index() -> FileResponse:
        return FileResponse(STATIC_DIR / "index.html")

    return app


app = create_app()
