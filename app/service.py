import sqlite3
from pathlib import Path

from . import storage
from .config import NODE_CAPACITIES
from .models import Node, Overview, Task, TaskCreate, TaskStatus
from .scheduler import SchedulingPolicy, plan_allocations


class TaskNotFound(Exception):
    pass


class InvalidTransition(Exception):
    pass


def require_task(db: sqlite3.Connection, task_id: int) -> Task:
    task = storage.task(db, task_id)
    if task is None:
        raise TaskNotFound(f"任务 #{task_id} 不存在。")
    return task


class TaskService:
    def __init__(self, path: Path, policy: SchedulingPolicy = SchedulingPolicy.FAIR_BACKFILL):
        self.path = path
        self.policy = policy

    def initialize(self) -> None:
        storage.initialize(self.path)
        with storage.transaction(self.path, write=True) as db:
            self.schedule(db)

    def schedule(self, db: sqlite3.Connection) -> None:
        placements = plan_allocations(
            storage.queue(db), storage.free_gpu_ids(db), NODE_CAPACITIES, self.policy
        )
        for task_id, node, gpu_ids in placements:
            storage.allocate(db, task_id, node, gpu_ids)

    def submit(self, request: TaskCreate) -> Task:
        with storage.transaction(self.path, write=True) as db:
            task_id = storage.enqueue(db, request)
            self.schedule(db)
            return require_task(db, task_id)

    def finish(self, task_id: int, *, cancel: bool) -> Task:
        target = TaskStatus.CANCELED if cancel else TaskStatus.COMPLETED
        with storage.transaction(self.path, write=True) as db:
            task = require_task(db, task_id)
            if task.status == target:
                return task
            allowed = task.status == TaskStatus.RUNNING or (
                task.status == TaskStatus.QUEUED and target == TaskStatus.CANCELED
            )
            if not allowed:
                raise InvalidTransition(f"任务 #{task_id} 当前为 {task.status}，无法转为 {target}。")
            storage.finish(db, task, target)
            # Removing a queued head can also unblock a FIFO queue or release a reservation.
            self.schedule(db)
            return require_task(db, task_id)

    def overview(self) -> Overview:
        with storage.transaction(self.path) as db:
            return Overview(
                scheduling_policy=self.policy, tasks=storage.tasks(db), nodes=storage.nodes(db, self.policy)
            )

    def tasks(self) -> list[Task]:
        with storage.transaction(self.path) as db:
            return storage.tasks(db)

    def nodes(self) -> list[Node]:
        with storage.transaction(self.path) as db:
            return storage.nodes(db, self.policy)

    def task(self, task_id: int) -> Task:
        with storage.transaction(self.path) as db:
            return require_task(db, task_id)
