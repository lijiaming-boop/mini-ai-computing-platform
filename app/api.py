from typing import Annotated

from fastapi import APIRouter, FastAPI, Header, Path, Request
from fastapi.responses import JSONResponse

from .models import Node, Overview, Task, TaskCreate
from .service import InvalidTransition, SubmissionConflict, TaskNotFound, TaskService
from .storage import StorageBusy

TaskId = Annotated[int, Path(gt=0, le=2**63 - 1)]


def register_api(app: FastAPI, service: TaskService) -> None:
    router = APIRouter(prefix="/api")

    @router.post("/tasks", status_code=201)
    def submit(
        request: TaskCreate,
        idempotency_key: Annotated[str | None, Header(pattern=r"^[A-Za-z0-9._:-]{1,128}$")] = None,
    ) -> Task:
        return service.submit(request, idempotency_key)

    @router.get("/overview")
    def overview() -> Overview:
        return service.overview()

    @router.get("/tasks")
    def tasks() -> list[Task]:
        return service.tasks()

    @router.get("/nodes")
    def nodes() -> list[Node]:
        return service.nodes()

    @router.get("/tasks/{id}")
    def task(id: TaskId) -> Task:
        return service.task(id)

    @router.post("/tasks/{id}/complete")
    def complete(id: TaskId) -> Task:
        return service.finish(id, cancel=False)

    @router.post("/tasks/{id}/cancel")
    def cancel(id: TaskId) -> Task:
        return service.finish(id, cancel=True)

    def error_response(status: int):
        async def handler(request: Request, exc: Exception) -> JSONResponse:
            return JSONResponse({"detail": str(exc)}, status_code=status)
        return handler

    app.add_exception_handler(TaskNotFound, error_response(404))
    app.add_exception_handler(InvalidTransition, error_response(409))
    app.add_exception_handler(SubmissionConflict, error_response(409))
    app.add_exception_handler(StorageBusy, error_response(503))
    app.include_router(router)
