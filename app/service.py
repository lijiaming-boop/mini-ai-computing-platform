import sqlite3
from pathlib import Path
from typing import NamedTuple

import psycopg

from . import storage
from .config import NODE_CAPACITIES
from .models import Overview, SimulationNode, Task, TaskCreate, TaskStatus
from .scheduler import Placement, SchedulingPolicy, plan_allocations


class TaskNotFound(Exception):
    pass


class InvalidTransition(Exception):
    pass


class SubmissionConflict(Exception):
    pass


class FinishResult(NamedTuple):
    task: Task
    previous_status: TaskStatus
    placements: list[Placement]


def require_task(db: storage.Connection, task_id: int) -> Task:
    task = storage.task(db, task_id)
    if task is None:
        raise TaskNotFound(f"任务 #{task_id} 不存在。")
    return task


class TaskService:
    def __init__(self, database: Path | str, policy: SchedulingPolicy = SchedulingPolicy.FAIR_BACKFILL):
        self.database = database
        self.policy = policy

    def initialize(self) -> None:
        storage.initialize(self.database)
        with storage.transaction(self.database, write=True) as db:
            self.schedule(db)

    def check_ready(self) -> None:
        try:
            with storage.transaction(self.database, write=True) as db:
                db.execute("UPDATE tasks SET status = status WHERE 1 = 0")
                storage.nodes(db, self.policy)
        except (sqlite3.DatabaseError, psycopg.DatabaseError) as exc:
            raise storage.StorageBusy("任务存储暂不可用。") from exc

    def schedule(self, db: storage.Connection) -> list[Placement]:
        placements = plan_allocations(
            storage.queue(db), storage.free_gpu_ids(db), NODE_CAPACITIES, self.policy
        )
        for task_id, node, gpu_ids in placements:
            storage.allocate(db, task_id, node, gpu_ids)
        return placements

    def submit(self, request: TaskCreate, key: str | None = None) -> Task:
        with storage.transaction(self.database, write=True) as db:
            if key is not None:
                existing = storage.submitted_task(db, key)
                if existing is not None:
                    if (existing.name, existing.gpu_count) != (request.name, request.gpu_count):
                        raise SubmissionConflict("同一 Idempotency-Key 已用于不同的任务参数。")
                    return existing
            task_id = storage.enqueue(db, request, key)
            self.schedule(db)
            return require_task(db, task_id)

    def finish(self, task_id: int, *, cancel: bool) -> FinishResult:
        target = TaskStatus.CANCELED if cancel else TaskStatus.COMPLETED
        with storage.transaction(self.database, write=True) as db:
            task = require_task(db, task_id)
            if task.status == target:
                return FinishResult(task, task.status, [])
            allowed = task.status == TaskStatus.RUNNING or (
                task.status == TaskStatus.QUEUED and target == TaskStatus.CANCELED
            )
            if not allowed:
                raise InvalidTransition(f"任务 #{task_id} 当前为 {task.status}，无法转为 {target}。")
            storage.finish(db, task, target)
            # Removing a queued head can also unblock a FIFO queue or release a reservation.
            placements = self.schedule(db)
            return FinishResult(require_task(db, task_id), task.status, placements)

    def overview(self) -> Overview:
        with storage.transaction(self.database) as db:
            return Overview(
                scheduling_policy=self.policy, tasks=storage.tasks(db), nodes=storage.nodes(db, self.policy)
            )

    def tasks(self) -> list[Task]:
        with storage.transaction(self.database) as db:
            return storage.tasks(db)

    def nodes(self) -> list[SimulationNode]:
        with storage.transaction(self.database) as db:
            return storage.nodes(db, self.policy)

    def task(self, task_id: int) -> Task:
        with storage.transaction(self.database) as db:
            return require_task(db, task_id)
