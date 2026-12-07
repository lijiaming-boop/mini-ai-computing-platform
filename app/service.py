import sqlite3
from pathlib import Path

from . import storage
from .models import Node, Overview, Task, TaskCreate, TaskStatus
from .scheduler import best_fit


class TaskNotFound(Exception):
    pass


class InvalidTransition(Exception):
    pass


def require_task(db: sqlite3.Connection, task_id: int) -> Task:
    task = storage.task(db, task_id)
    if task is None:
        raise TaskNotFound(f"任务 #{task_id} 不存在。")
    return task


def schedule(db: sqlite3.Connection) -> None:
    free = {node.node_id: node.free for node in storage.nodes(db)}
    for task_id, node in best_fit(storage.queue(db), free):
        storage.allocate(db, task_id, node)


class TaskService:
    def __init__(self, path: Path):
        self.path = path

    def submit(self, request: TaskCreate) -> Task:
        with storage.transaction(self.path, write=True) as db:
            task_id = storage.enqueue(db, request)
            schedule(db)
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
            if task.status == TaskStatus.RUNNING:
                schedule(db)
            return require_task(db, task_id)

    def overview(self) -> Overview:
        with storage.transaction(self.path) as db:
            return Overview(tasks=storage.tasks(db), nodes=storage.nodes(db))

    def tasks(self) -> list[Task]:
        with storage.transaction(self.path) as db:
            return storage.tasks(db)

    def nodes(self) -> list[Node]:
        with storage.transaction(self.path) as db:
            return storage.nodes(db)

    def task(self, task_id: int) -> Task:
        with storage.transaction(self.path) as db:
            return require_task(db, task_id)
