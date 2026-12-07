import sqlite3
from contextlib import closing, contextmanager
from datetime import UTC, datetime
from pathlib import Path

from .config import NODE_CAPACITIES
from .models import Node, Task, TaskCreate, TaskStatus

CREATE_TASKS = """
CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL CHECK (length(trim(name)) > 0),
    gpu_count INTEGER NOT NULL CHECK (typeof(gpu_count) = 'integer' AND gpu_count BETWEEN 1 AND 4),
    status TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED','RUNNING','COMPLETED','CANCELED')),
    node_id TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    CHECK ((status = 'RUNNING' AND node_id IS NOT NULL AND node_id IN ('node-a','node-b'))
        OR (status != 'RUNNING' AND node_id IS NULL))
)
"""
TASK_COLUMNS = "id, name, gpu_count, status, node_id, created_at, started_at, finished_at"


class StorageBusy(Exception):
    pass


def now() -> str:
    return datetime.now(UTC).isoformat()


@contextmanager
def transaction(path: Path, *, write: bool = False):
    with closing(sqlite3.connect(path, timeout=3, isolation_level=None)) as db:
        db.row_factory = sqlite3.Row
        try:
            with db:
                db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
                yield db
        except sqlite3.OperationalError as exc:
            if exc.sqlite_errorcode & 0xFF in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
                raise StorageBusy("数据库忙，请稍后重试。") from exc
            raise


def initialize(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path)) as db:
        if db.execute("PRAGMA journal_mode=WAL").fetchone()[0] != "wal":
            raise RuntimeError(f"Could not enable SQLite WAL at {path}")
        new_database = db.execute("SELECT 1 FROM sqlite_schema WHERE type = 'table'").fetchone() is None
    with transaction(path, write=new_database) as db:
        if new_database:
            db.execute(CREATE_TASKS)
            db.execute("CREATE INDEX IF NOT EXISTS tasks_queue ON tasks(status, id)")
            db.execute("CREATE INDEX IF NOT EXISTS tasks_usage ON tasks(status, node_id)")
        # Check the existing database before serving requests. Never rebuild it on failure.
        db.execute(f"SELECT {TASK_COLUMNS} FROM tasks LIMIT 0")
        if db.execute("PRAGMA quick_check").fetchone()[0] != "ok":
            raise RuntimeError(f"SQLite integrity check failed at {path}")
        if any(node.free < 0 for node in nodes(db)):
            raise RuntimeError(f"GPU allocations exceed node capacity at {path}")


def tasks(db: sqlite3.Connection) -> list[Task]:
    rows = db.execute(f"SELECT {TASK_COLUMNS} FROM tasks ORDER BY id")
    return [Task(**dict(row)) for row in rows]


def task(db: sqlite3.Connection, task_id: int) -> Task | None:
    row = db.execute(f"SELECT {TASK_COLUMNS} FROM tasks WHERE id = ?", (task_id,)).fetchone()
    return Task(**dict(row)) if row is not None else None


def nodes(db: sqlite3.Connection) -> list[Node]:
    used = dict(db.execute(
        "SELECT node_id, SUM(gpu_count) FROM tasks WHERE status = 'RUNNING' GROUP BY node_id"
    ))
    result = []
    for name, capacity in NODE_CAPACITIES.items():
        count = used.get(name, 0)
        result.append(Node(node_id=name, capacity=capacity, used=count, free=capacity - count))
    return result


def enqueue(db: sqlite3.Connection, request: TaskCreate) -> int:
    return db.execute(
        "INSERT INTO tasks (name, gpu_count, created_at) VALUES (?, ?, ?)",
        (request.name, request.gpu_count, now()),
    ).lastrowid


def queue(db: sqlite3.Connection) -> list[tuple[int, int]]:
    return [(row["id"], row["gpu_count"]) for row in db.execute(
        "SELECT id, gpu_count FROM tasks WHERE status = 'QUEUED' ORDER BY id"
    )]


def allocate(db: sqlite3.Connection, task_id: int, node: str) -> None:
    updated = db.execute(
        "UPDATE tasks SET status = 'RUNNING', node_id = ?, started_at = ? "
        "WHERE id = ? AND status = 'QUEUED'", (node, now(), task_id),
    )
    if updated.rowcount != 1:
        raise RuntimeError(f"Task {task_id} left the queue during allocation")


def finish(db: sqlite3.Connection, previous: Task, target: TaskStatus) -> None:
    updated = db.execute(
        "UPDATE tasks SET status = ?, node_id = NULL, finished_at = ? WHERE id = ? AND status = ?",
        (target, now(), previous.id, previous.status),
    )
    if updated.rowcount != 1:
        raise RuntimeError(f"Task {previous.id} changed during transition")
