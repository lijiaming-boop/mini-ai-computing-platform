from enum import StrEnum
from typing import Annotated

from pydantic import BaseModel, Field, StringConstraints

from .scheduler import SchedulingPolicy


class TaskStatus(StrEnum):
    QUEUED = "QUEUED"
    RUNNING = "RUNNING"
    COMPLETED = "COMPLETED"
    CANCELED = "CANCELED"


class TaskCreate(BaseModel):
    name: Annotated[str, StringConstraints(strict=True, strip_whitespace=True, min_length=1)]
    gpu_count: Annotated[int, Field(strict=True, ge=1, le=4)]


class Task(TaskCreate):
    id: int
    status: TaskStatus
    node_id: str | None
    gpu_ids: list[int]
    created_at: str
    started_at: str | None
    finished_at: str | None


class Node(BaseModel):
    node_id: str
    capacity: int
    used: int
    free: int
    available_to_new: int


class Overview(BaseModel):
    scheduling_policy: SchedulingPolicy
    tasks: list[Task]
    nodes: list[Node]
