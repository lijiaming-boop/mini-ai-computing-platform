import logging
from typing import Annotated

from fastapi import APIRouter, Depends, FastAPI, Header, Path, Request, Response
from fastapi.responses import JSONResponse
from kubernetes.client.exceptions import ApiException
from urllib3.exceptions import HTTPError

from .kubernetes_service import KubernetesTaskService
from .models import ClusterOverview, ClusterTask, Node, Overview, SimulationNode, Task, TaskCreate
from .service import FinishResult, InvalidTransition, SubmissionConflict, TaskNotFound, TaskService
from .storage import StorageBusy

TaskId = Annotated[int, Path(gt=0, le=2**63 - 1)]
TaskResponse = ClusterTask | Task


def task_service(request: Request) -> TaskService | KubernetesTaskService:
    return request.app.state.service


Service = Annotated[TaskService | KubernetesTaskService, Depends(task_service)]


def register_api(app: FastAPI) -> None:
    router = APIRouter(prefix="/api")

    @router.post("/tasks", status_code=201)
    def submit(
        request: TaskCreate,
        service: Service,
        idempotency_key: Annotated[str | None, Header(pattern=r"^[A-Za-z0-9._:-]{1,128}$")] = None,
    ) -> TaskResponse:
        return service.submit(request, idempotency_key)

    @router.get("/overview")
    def overview(service: Service) -> ClusterOverview | Overview:
        return service.overview()

    @router.get("/tasks")
    def tasks(service: Service) -> list[TaskResponse]:
        return service.tasks()

    @router.get("/nodes")
    def nodes(service: Service) -> list[SimulationNode | Node]:
        return service.nodes()

    @router.get("/tasks/{id}")
    def task(id: TaskId, service: Service) -> TaskResponse:
        return service.task(id)

    def finish_task(id: int, service: Service, response: Response, *, cancel: bool) -> TaskResponse:
        result = service.finish(id, cancel=cancel)
        if isinstance(result, FinishResult):
            response.headers["Task-Previous-Status"] = result.previous_status.value
            response.headers["Task-Started-Ids"] = ",".join(str(p.task_id) for p in result.placements)
            return result.task
        return result

    @router.post("/tasks/{id}/complete")
    def complete(id: TaskId, service: Service, response: Response) -> TaskResponse:
        return finish_task(id, service, response, cancel=False)

    @router.post("/tasks/{id}/cancel")
    def cancel(id: TaskId, service: Service, response: Response) -> TaskResponse:
        return finish_task(id, service, response, cancel=True)

    def error_response(status: int):
        async def handler(request: Request, exc: Exception) -> JSONResponse:
            return JSONResponse({"detail": str(exc)}, status_code=status)
        return handler

    app.add_exception_handler(TaskNotFound, error_response(404))
    app.add_exception_handler(InvalidTransition, error_response(409))
    app.add_exception_handler(SubmissionConflict, error_response(409))
    app.add_exception_handler(StorageBusy, error_response(503))

    @app.exception_handler(HTTPError)
    @app.exception_handler(ApiException)
    async def cluster_error(request: Request, exc: Exception):
        logging.getLogger("uvicorn.error").warning("Kubernetes API request failed: %s", exc)
        return JSONResponse({"detail": "Kubernetes API 请求失败，请检查集群连接、权限和服务日志。"}, status_code=503)

    app.include_router(router)
