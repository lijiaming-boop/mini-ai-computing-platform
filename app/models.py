from enum import StrEnum
from typing import Annotated, Literal

from pydantic import BaseModel, Field, StringConstraints, field_serializer

from .scheduler import SchedulingPolicy


class TaskStatus(StrEnum):
    QUEUED = "QUEUED"
    RUNNING = "RUNNING"
    FINISHING = "FINISHING"
    COMPLETED = "COMPLETED"
    CANCELED = "CANCELED"
    CANCELING = "CANCELING"
    FAILED = "FAILED"


class TaskCreate(BaseModel):
    name: Annotated[str, StringConstraints(strict=True, strip_whitespace=True, min_length=1)]
    gpu_count: Annotated[int, Field(strict=True, ge=1, le=4)]


class TaskRecord(TaskCreate):
    id: int = Field(gt=0)
    status: TaskStatus
    node_id: str | None
    created_at: str
    started_at: str | None
    finished_at: str | None

    @field_serializer("id", when_used="json")
    def serialize_id(self, task_id: int) -> int | str:
        return task_id if task_id < 2**53 else str(task_id)


class Task(TaskRecord):
    gpu_ids: list[int]


class Node(BaseModel):
    node_id: str
    capacity: int
    used: int
    free: int


class SimulationNode(Node):
    available_to_new: int


class Overview(BaseModel):
    scheduling_policy: SchedulingPolicy
    tasks: list[Task]
    nodes: list[SimulationNode]


class ClusterTask(TaskRecord):
    job_name: str
    message: str | None


class ClusterOverview(BaseModel):
    backend: Literal["kubernetes"]
    tasks: list[ClusterTask]
    nodes: list[Node]
