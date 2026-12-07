import sqlite3
from contextlib import closing, contextmanager
from datetime import UTC, datetime
from pathlib import Path

import psycopg
from psycopg.rows import dict_row

from .config import NODE_CAPACITIES
from .models import Node, Task, TaskCreate, TaskStatus

Connection = sqlite3.Connection | psycopg.Connection
# All replicas of this cluster must acquire the same transaction-scoped key.
SCHEDULER_LOCK = 0x4D414950

CREATE_TASKS = """
CREATE TABLE IF NOT EXISTS tasks (
    id {primary_key},
    name TEXT NOT NULL CHECK (length(trim(name)) > 0),
    gpu_count INTEGER NOT NULL CHECK ({integer_check}gpu_count BETWEEN 1 AND 4),
    status TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED','RUNNING','COMPLETED','CANCELED')),
    node_id TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    submission_key TEXT,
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
def transaction(database: Path | str, *, write: bool = False):
    if isinstance(database, str):
        try:
            with psycopg.connect(
                database, row_factory=dict_row, connect_timeout=3, target_session_attrs="read-write",
            ) as db:
                # A writer must see commits made while it waited for the lock.
                db.isolation_level = (
                    psycopg.IsolationLevel.READ_COMMITTED if write else psycopg.IsolationLevel.REPEATABLE_READ
                )
                db.read_only = not write
                db.execute("SET LOCAL lock_timeout = '3s'")
                if write:
                    db.execute("SET LOCAL idle_in_transaction_session_timeout = '30s'")
                    db.execute("SELECT pg_advisory_xact_lock(%s)", (SCHEDULER_LOCK,))
                yield db
        except psycopg.OperationalError as exc:
            raise StorageBusy("共享数据库暂不可用，请检查任务状态后重试。") from exc
        return

    with closing(sqlite3.connect(database, timeout=3, isolation_level=None)) as db:
        db.row_factory = sqlite3.Row
        try:
            with db:
                db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
                yield db
        except sqlite3.OperationalError as exc:
            if exc.sqlite_errorcode & 0xFF in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
                raise StorageBusy("数据库忙，请稍后重试。") from exc
            raise


def check_recovery(db: sqlite3.Connection) -> None:
    if db.execute("PRAGMA quick_check").fetchone()[0] != "ok":
        raise ValueError("SQLite integrity check failed")
    primary_key = [(row["name"], row["type"].upper()) for row in db.execute(
        "PRAGMA table_info(tasks)"
    ) if row["pk"]]
    if primary_key != [("id", "INTEGER")]:
        raise ValueError("Expected tasks.id to be the integer primary key")
    check_allocations(db)


def check_allocations(db: Connection) -> None:
    for row in db.execute(f"SELECT {TASK_COLUMNS} FROM tasks"):
        task = Task(**dict(row))
        if task.status == TaskStatus.RUNNING:
            if task.node_id not in NODE_CAPACITIES:
                raise ValueError(f"Running task {task.id} has no valid node")
        elif task.node_id is not None:
            raise ValueError(f"Inactive task {task.id} still has a node")

        if task.status == TaskStatus.QUEUED and task.started_at is not None:
            raise ValueError(f"Queued task {task.id} has a start time")
        if task.status in (TaskStatus.RUNNING, TaskStatus.COMPLETED) and task.started_at is None:
            raise ValueError(f"Missing start time for task {task.id}")
        terminal = task.status in (TaskStatus.COMPLETED, TaskStatus.CANCELED)
        if terminal != (task.finished_at is not None):
            raise ValueError(f"Inconsistent finish time for task {task.id}")
    if any(node.free < 0 for node in nodes(db)):
        raise ValueError("GPU allocations exceed node capacity")


def create_schema(db: Connection) -> None:
    sqlite = isinstance(db, sqlite3.Connection)
    db.execute(CREATE_TASKS.format(
        primary_key="INTEGER PRIMARY KEY AUTOINCREMENT" if sqlite else "BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY",
        integer_check="typeof(gpu_count) = 'integer' AND " if sqlite else "",
    ))
    if sqlite and "submission_key" not in {r["name"] for r in db.execute("PRAGMA table_info(tasks)")}:
        db.execute("ALTER TABLE tasks ADD COLUMN submission_key TEXT")
    db.execute("CREATE INDEX IF NOT EXISTS tasks_queue ON tasks(status, id)")
    db.execute("CREATE INDEX IF NOT EXISTS tasks_usage ON tasks(status, node_id)")
    db.execute("CREATE UNIQUE INDEX IF NOT EXISTS tasks_submission ON tasks(submission_key) "
               "WHERE submission_key IS NOT NULL")


def initialize(database: Path | str) -> None:
    if isinstance(database, str):
        with transaction(database, write=True) as db:
            create_schema(db)
        with transaction(database) as db:
            check_allocations(db)
        return

    path = database
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path, isolation_level=None)) as db:
        db.row_factory = sqlite3.Row
        try:
            with db:
                db.execute("BEGIN")
                empty = db.execute("SELECT 1 FROM sqlite_schema LIMIT 1").fetchone() is None
                if not empty:
                    check_recovery(db)
                # The column and its unique index are installed in one transaction.
                needs_schema = db.execute(
                    "SELECT 1 FROM sqlite_schema WHERE type='index' AND name='tasks_submission'"
                ).fetchone() is None
        except (sqlite3.DatabaseError, ValueError) as exc:
            raise RuntimeError(f"Cannot recover SQLite database at {path}: {exc}") from exc

        if db.execute("PRAGMA journal_mode=WAL").fetchone()[0] != "wal":
            raise RuntimeError(f"Could not enable SQLite WAL at {path}")
        if needs_schema:
            with db:
                db.execute("BEGIN IMMEDIATE")
                create_schema(db)


def execute(db: Connection, statement: str, params: tuple):
    """Bind parameters in our static DML statements using the driver's placeholder."""
    if isinstance(db, sqlite3.Connection):
        statement = statement.replace("%s", "?")
    return db.execute(statement, params)


def tasks(db: Connection) -> list[Task]:
    rows = db.execute(f"SELECT {TASK_COLUMNS} FROM tasks ORDER BY id")
    return [Task(**dict(row)) for row in rows]


def task(db: Connection, task_id: int) -> Task | None:
    row = execute(db, f"SELECT {TASK_COLUMNS} FROM tasks WHERE id = %s", (task_id,)).fetchone()
    return Task(**dict(row)) if row is not None else None


def nodes(db: Connection) -> list[Node]:
    rows = db.execute(
        "SELECT node_id, SUM(gpu_count) AS used FROM tasks WHERE status = 'RUNNING' GROUP BY node_id"
    )
    used = {row["node_id"]: row["used"] for row in rows}
    result = []
    for name, capacity in NODE_CAPACITIES.items():
        count = used.get(name, 0)
        result.append(Node(node_id=name, capacity=capacity, used=count, free=capacity - count))
    return result


def submitted_task(db: Connection, key: str) -> Task | None:
    row = execute(db, f"SELECT {TASK_COLUMNS} FROM tasks WHERE submission_key = %s", (key,)).fetchone()
    return Task(**dict(row)) if row is not None else None


def enqueue(db: Connection, request: TaskCreate, key: str | None = None) -> int:
    row = execute(
        db,
        "INSERT INTO tasks (name, gpu_count, created_at, submission_key) VALUES (%s, %s, %s, %s) RETURNING id",
        (request.name, request.gpu_count, now(), key),
    ).fetchone()
    return row["id"]


def queue(db: Connection) -> list[tuple[int, int]]:
    return [(row["id"], row["gpu_count"]) for row in db.execute(
        "SELECT id, gpu_count FROM tasks WHERE status = 'QUEUED' ORDER BY id"
    )]


def allocate(db: Connection, task_id: int, node: str) -> None:
    updated = execute(
        db,
        "UPDATE tasks SET status = 'RUNNING', node_id = %s, started_at = %s "
        "WHERE id = %s AND status = 'QUEUED'", (node, now(), task_id),
    )
    if updated.rowcount != 1:
        raise RuntimeError(f"Task {task_id} left the queue during allocation")


def finish(db: Connection, previous: Task, target: TaskStatus) -> None:
    updated = execute(
        db,
        "UPDATE tasks SET status = %s, node_id = NULL, finished_at = %s WHERE id = %s AND status = %s",
        (target, now(), previous.id, previous.status),
    )
    if updated.rowcount != 1:
        raise RuntimeError(f"Task {previous.id} changed during transition")
