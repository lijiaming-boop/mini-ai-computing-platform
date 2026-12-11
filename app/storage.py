import sqlite3
from collections import defaultdict
from contextlib import closing, contextmanager
from datetime import UTC, datetime
from pathlib import Path

import psycopg
from psycopg.rows import dict_row

from .config import NODE_CAPACITIES
from .models import SimulationNode, Task, TaskRecord, TaskCreate, TaskStatus
from .scheduler import SchedulingPolicy, backfill_slots, choose_gpu_ids

Connection = sqlite3.Connection | psycopg.Connection
# All replicas of this cluster must acquire the same transaction-scoped key.
SCHEDULER_LOCK = 0x4D414950

TASK_SCHEMA = """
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
CREATE_TASKS = TASK_SCHEMA.format(
    primary_key="INTEGER PRIMARY KEY AUTOINCREMENT",
    integer_check="typeof(gpu_count) = 'integer' AND ",
)
TASK_COLUMNS = "id, name, gpu_count, status, node_id, created_at, started_at, finished_at"
CREATE_ALLOCATIONS = """
CREATE TABLE gpu_allocations (
    node_id TEXT NOT NULL,
    gpu_id INTEGER NOT NULL CHECK (gpu_id >= 0),
    task_id BIGINT NOT NULL REFERENCES tasks(id),
    PRIMARY KEY (node_id, gpu_id)
)
"""


class StorageBusy(Exception):
    pass


def task_timestamp(db: Connection, task_id: int | None = None) -> str:
    if isinstance(db, sqlite3.Connection):
        return datetime.now(UTC).isoformat()
    # Older replicas may have recorded a task's creation or start ahead of the database clock.
    row = db.execute("""
        SELECT GREATEST(clock_timestamp(), (
            SELECT GREATEST(created_at::timestamptz, started_at::timestamptz)
            FROM tasks WHERE id = %s
        )) AS event_time
    """, (task_id,)).fetchone()
    return row["event_time"].astimezone(UTC).isoformat()


@contextmanager
def transaction(database: Path | str, *, write: bool = False, allow_create: bool = False):
    if isinstance(database, str):
        try:
            with psycopg.connect(
                database, row_factory=dict_row, connect_timeout=3, target_session_attrs="read-write",
                client_encoding="UTF8",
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
        except (
            psycopg.OperationalError, psycopg.errors.ReadOnlySqlTransaction, psycopg.errors.InsufficientPrivilege,
        ) as exc:
            raise StorageBusy("共享数据库暂不可用，请检查任务状态后重试。") from exc
        return

    mode = ("rwc" if allow_create else "rw") if write else "ro"
    target = database.resolve().as_uri() + "?mode=" + mode
    try:
        with closing(sqlite3.connect(target, uri=True, timeout=3, isolation_level=None)) as db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA foreign_keys=ON")
            with db:
                db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
                yield db
    except sqlite3.OperationalError as exc:
        code = exc.sqlite_errorcode & 0xFF
        if code in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
            raise StorageBusy("数据库忙，请稍后重试。") from exc
        if code in (sqlite3.SQLITE_READONLY, sqlite3.SQLITE_CANTOPEN):
            raise StorageBusy("任务数据库不可访问或只读。") from exc
        raise


def execute(db: Connection, statement: str, params: tuple):
    """Bind parameters in our static DML statements using the driver's placeholder."""
    if isinstance(db, sqlite3.Connection):
        statement = statement.replace("%s", "?")
    return db.execute(statement, params)


def create_schema(db: Connection) -> None:
    if isinstance(db, sqlite3.Connection):
        db.execute(CREATE_TASKS)
        columns = {row["name"] for row in db.execute("PRAGMA table_info(tasks)")}
        if "submission_key" not in columns:
            db.execute("ALTER TABLE tasks ADD COLUMN submission_key TEXT")
    else:
        db.execute(TASK_SCHEMA.format(
            primary_key="BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY", integer_check="",
        ))
    db.execute("CREATE INDEX IF NOT EXISTS tasks_queue ON tasks(status, id)")
    db.execute("CREATE INDEX IF NOT EXISTS tasks_usage ON tasks(status, node_id)")
    db.execute("CREATE UNIQUE INDEX IF NOT EXISTS tasks_submission ON tasks(submission_key) "
               "WHERE submission_key IS NOT NULL")


def check_sqlite_recovery(db: sqlite3.Connection) -> None:
    if db.execute("PRAGMA quick_check").fetchone()[0] != "ok":
        raise ValueError("SQLite integrity check failed")
    primary_key = [(row["name"], row["type"].upper()) for row in db.execute(
        "PRAGMA table_info(tasks)"
    ) if row["pk"]]
    if primary_key != [("id", "INTEGER")]:
        raise ValueError("Expected tasks.id to be the integer primary key")


def check_task_recovery(db: Connection) -> None:
    for row in db.execute(f"SELECT {TASK_COLUMNS} FROM tasks"):
        task = TaskRecord(**dict(row))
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


def migrate_gpu_allocations(db: Connection) -> None:
    """Assign stable slot IDs to legacy running tasks inside the startup transaction."""
    db.execute(CREATE_ALLOCATIONS)
    db.execute("CREATE INDEX allocations_task ON gpu_allocations(task_id, gpu_id)")
    free = {node: set(range(capacity)) for node, capacity in NODE_CAPACITIES.items()}
    for row in db.execute("SELECT id, node_id, gpu_count FROM tasks WHERE status = 'RUNNING' ORDER BY id"):
        slots = free[row["node_id"]]
        if len(slots) < row["gpu_count"]:
            raise ValueError(f"GPU allocations exceed capacity on {row['node_id']}")
        gpu_ids = choose_gpu_ids(slots, row["gpu_count"])
        record_gpu_ids(db, row["id"], row["node_id"], gpu_ids)
        slots.difference_update(gpu_ids)


def check_allocations(db: Connection) -> None:
    inconsistent = db.execute("""
        SELECT t.id FROM tasks t LEFT JOIN gpu_allocations a ON a.task_id = t.id
        GROUP BY t.id, t.status, t.gpu_count
        HAVING COUNT(a.gpu_id) != CASE WHEN t.status = 'RUNNING' THEN t.gpu_count ELSE 0 END
            OR SUM(CASE WHEN a.node_id != t.node_id THEN 1 ELSE 0 END) > 0
        LIMIT 1
    """).fetchone()
    if inconsistent:
        raise ValueError("Inconsistent task GPU allocations")
    free_gpu_ids(db)


def initialize(database: Path | str) -> None:
    if isinstance(database, str):
        with transaction(database, write=True) as db:
            create_schema(db)
            check_task_recovery(db)
            allocation_id = db.execute("""
                SELECT data_type FROM information_schema.columns
                WHERE table_schema = current_schema() AND table_name = 'gpu_allocations' AND column_name = 'task_id'
            """).fetchone()
            if allocation_id is None:
                migrate_gpu_allocations(db)
            elif allocation_id["data_type"] == "integer":
                db.execute("ALTER TABLE gpu_allocations ALTER COLUMN task_id TYPE BIGINT")
            check_allocations(db)
        return

    path = database
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        with transaction(path, write=True, allow_create=True) as db:
            version = db.execute("PRAGMA user_version").fetchone()[0]
            if version not in (0, 1):
                raise ValueError(f"Unsupported database version {version}")
            empty = db.execute("SELECT 1 FROM sqlite_schema LIMIT 1").fetchone() is None
            if not empty:
                check_sqlite_recovery(db)
            create_schema(db)
            check_task_recovery(db)
            if version == 0:
                migrate_gpu_allocations(db)
                db.execute("PRAGMA user_version=1")
            check_allocations(db)
            if db.execute("PRAGMA foreign_key_check").fetchone():
                raise ValueError("SQLite foreign key check failed")
        with closing(sqlite3.connect(path, isolation_level=None)) as db:
            if db.execute("PRAGMA journal_mode=WAL").fetchone()[0] != "wal":
                raise ValueError("Could not enable SQLite WAL")
    except (sqlite3.DatabaseError, ValueError) as exc:
        raise RuntimeError(f"Cannot recover SQLite database at {path}: {exc}") from exc


def tasks(db: Connection) -> list[Task]:
    assigned: dict[int, list[int]] = defaultdict(list)
    for row in db.execute("SELECT task_id, gpu_id FROM gpu_allocations ORDER BY task_id, gpu_id"):
        assigned[row["task_id"]].append(row["gpu_id"])
    rows = db.execute(f"SELECT {TASK_COLUMNS} FROM tasks ORDER BY id")
    return [Task(**dict(row), gpu_ids=assigned.get(row["id"], [])) for row in rows]


def task_from_row(db: Connection, row) -> Task | None:
    if row is None:
        return None
    ids = execute(db, "SELECT gpu_id FROM gpu_allocations WHERE task_id = %s ORDER BY gpu_id", (row["id"],))
    return Task(**dict(row), gpu_ids=[entry["gpu_id"] for entry in ids])


def task(db: Connection, task_id: int) -> Task | None:
    row = execute(db, f"SELECT {TASK_COLUMNS} FROM tasks WHERE id = %s", (task_id,)).fetchone()
    return task_from_row(db, row)


def free_gpu_ids(db: Connection) -> dict[str, set[int]]:
    free = {node: set(range(capacity)) for node, capacity in NODE_CAPACITIES.items()}
    for row in db.execute("SELECT node_id, gpu_id FROM gpu_allocations"):
        node, gpu_id = row["node_id"], row["gpu_id"]
        if node not in free or gpu_id not in free[node]:
            raise ValueError(f"Invalid allocation for {node} GPU {gpu_id}")
        free[node].remove(gpu_id)
    return free


def nodes(db: Connection, policy: SchedulingPolicy = SchedulingPolicy.FAIR_BACKFILL) -> list[SimulationNode]:
    free = free_gpu_ids(db)
    head = db.execute("SELECT gpu_count FROM tasks WHERE status = 'QUEUED' ORDER BY id LIMIT 1").fetchone()
    available = free if head is None else backfill_slots(free, NODE_CAPACITIES, head["gpu_count"], policy)
    return [
        SimulationNode(
            node_id=name, capacity=capacity, used=capacity - len(free[name]),
            free=len(free[name]), available_to_new=len(available[name]),
        )
        for name, capacity in NODE_CAPACITIES.items()
    ]


def submitted_task(db: Connection, key: str) -> Task | None:
    row = execute(db, f"SELECT {TASK_COLUMNS} FROM tasks WHERE submission_key = %s", (key,)).fetchone()
    return task_from_row(db, row)


def enqueue(db: Connection, request: TaskCreate, key: str | None = None) -> int:
    row = execute(
        db,
        "INSERT INTO tasks (name, gpu_count, created_at, submission_key) VALUES (%s, %s, %s, %s) RETURNING id",
        (request.name, request.gpu_count, task_timestamp(db), key),
    ).fetchone()
    return row["id"]


def queue(db: Connection) -> list[tuple[int, int]]:
    return [(row["id"], row["gpu_count"]) for row in db.execute(
        "SELECT id, gpu_count FROM tasks WHERE status = 'QUEUED' ORDER BY id"
    )]


def record_gpu_ids(db: Connection, task_id: int, node: str, gpu_ids: tuple[int, ...]) -> None:
    for gpu_id in gpu_ids:
        execute(db, "INSERT INTO gpu_allocations (node_id, gpu_id, task_id) VALUES (%s, %s, %s)",
                (node, gpu_id, task_id))


def allocate(db: Connection, task_id: int, node: str, gpu_ids: tuple[int, ...]) -> None:
    updated = execute(
        db,
        "UPDATE tasks SET status = 'RUNNING', node_id = %s, started_at = %s "
        "WHERE id = %s AND status = 'QUEUED'", (node, task_timestamp(db, task_id), task_id),
    )
    if updated.rowcount != 1:
        raise RuntimeError(f"Task {task_id} left the queue during allocation")
    record_gpu_ids(db, task_id, node, gpu_ids)


def finish(db: Connection, previous: Task, target: TaskStatus) -> None:
    updated = execute(
        db,
        "UPDATE tasks SET status = %s, node_id = NULL, finished_at = %s WHERE id = %s AND status = %s",
        (target, task_timestamp(db, previous.id), previous.id, previous.status),
    )
    if updated.rowcount != 1:
        raise RuntimeError(f"Task {previous.id} changed during transition")
    execute(db, "DELETE FROM gpu_allocations WHERE task_id = %s", (previous.id,))
