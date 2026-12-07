from enum import StrEnum
from typing import Annotated, Literal

from pydantic import BaseModel, Field, StringConstraints


class TaskStatus(StrEnum):
    QUEUED = "QUEUED"
    RUNNING = "RUNNING"
    COMPLETED = "COMPLETED"
    CANCELED = "CANCELED"
    CANCELING = "CANCELING"
    FAILED = "FAILED"


class TaskCreate(BaseModel):
    name: Annotated[str, StringConstraints(strict=True, strip_whitespace=True, min_length=1)]
    gpu_count: Annotated[int, Field(strict=True, ge=1, le=4)]


class Task(TaskCreate):
    id: int
    status: TaskStatus
    node_id: str | None
    created_at: str
    started_at: str | None
    finished_at: str | None


class Node(BaseModel):
    node_id: str
    capacity: int
    used: int
    free: int


class Overview(BaseModel):
    tasks: list[Task]
    nodes: list[Node]


class ClusterTask(Task):
    job_name: str
    message: str | None


class ClusterOverview(Overview):
    backend: Literal["kubernetes"]
    tasks: list[ClusterTask]
