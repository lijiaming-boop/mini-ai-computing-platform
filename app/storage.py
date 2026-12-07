import sqlite3
from collections import defaultdict
from contextlib import closing, contextmanager
from datetime import UTC, datetime
from pathlib import Path

from .config import NODE_CAPACITIES
from .models import Node, Task, TaskCreate, TaskStatus
from .scheduler import SchedulingPolicy, backfill_slots, choose_gpu_ids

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
CREATE_ALLOCATIONS = """
CREATE TABLE gpu_allocations (
    node_id TEXT NOT NULL,
    gpu_id INTEGER NOT NULL CHECK (gpu_id >= 0),
    task_id INTEGER NOT NULL REFERENCES tasks(id),
    PRIMARY KEY (node_id, gpu_id)
)
"""


class StorageBusy(Exception):
    pass


def now() -> str:
    return datetime.now(UTC).isoformat()


@contextmanager
def transaction(path: Path, *, write: bool = False):
    with closing(sqlite3.connect(path, timeout=3, isolation_level=None)) as db:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        try:
            with db:
                db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
                yield db
        except sqlite3.OperationalError as exc:
            if exc.sqlite_errorcode & 0xFF in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
                raise StorageBusy("数据库忙，请稍后重试。") from exc
            raise


def migrate_gpu_allocations(db: sqlite3.Connection) -> None:
    """Assign stable slot IDs to legacy running tasks inside the startup transaction."""
    db.execute(CREATE_ALLOCATIONS)
    db.execute("CREATE INDEX allocations_task ON gpu_allocations(task_id, gpu_id)")
    free = free_gpu_ids(db)
    running = db.execute("SELECT id, node_id, gpu_count FROM tasks WHERE status = 'RUNNING' ORDER BY id")
    for row in running:
        slots = free[row["node_id"]]
        if len(slots) < row["gpu_count"]:
            raise RuntimeError(f"GPU allocations exceed capacity on {row['node_id']}")
        gpu_ids = choose_gpu_ids(slots, row["gpu_count"])
        record_gpu_ids(db, row["id"], row["node_id"], gpu_ids)
        slots.difference_update(gpu_ids)
    db.execute("PRAGMA user_version=1")


def initialize(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path)) as db:
        if db.execute("PRAGMA journal_mode=WAL").fetchone()[0] != "wal":
            raise RuntimeError(f"Could not enable SQLite WAL at {path}")
    with transaction(path, write=True) as db:
        version = db.execute("PRAGMA user_version").fetchone()[0]
        if version not in (0, 1):
            raise RuntimeError(f"Unsupported database version {version} at {path}")
        if db.execute("SELECT 1 FROM sqlite_schema WHERE type = 'table'").fetchone() is None:
            db.execute(CREATE_TASKS)
            db.execute("CREATE INDEX IF NOT EXISTS tasks_queue ON tasks(status, id)")
            db.execute("CREATE INDEX IF NOT EXISTS tasks_usage ON tasks(status, node_id)")
        # Check the existing database before serving requests. Never rebuild it on failure.
        db.execute(f"SELECT {TASK_COLUMNS} FROM tasks LIMIT 0")
        if db.execute("PRAGMA quick_check").fetchone()[0] != "ok":
            raise RuntimeError(f"SQLite integrity check failed at {path}")
        if version == 0:
            migrate_gpu_allocations(db)
        inconsistent = db.execute("""
            SELECT t.id FROM tasks t LEFT JOIN gpu_allocations a ON a.task_id = t.id
            GROUP BY t.id
            HAVING COUNT(a.gpu_id) != CASE WHEN t.status = 'RUNNING' THEN t.gpu_count ELSE 0 END
                OR MAX(a.node_id != t.node_id) = 1
            LIMIT 1
        """).fetchone()
        if inconsistent or db.execute("PRAGMA foreign_key_check").fetchone():
            raise RuntimeError(f"Inconsistent task GPU allocations at {path}")
        free_gpu_ids(db)  # Check every persisted slot against the configured hardware.


def tasks(db: sqlite3.Connection) -> list[Task]:
    assigned: dict[int, list[int]] = defaultdict(list)
    for task_id, gpu_id in db.execute("SELECT task_id, gpu_id FROM gpu_allocations ORDER BY task_id, gpu_id"):
        assigned[task_id].append(gpu_id)
    rows = db.execute(f"SELECT {TASK_COLUMNS} FROM tasks ORDER BY id")
    return [Task(**dict(row), gpu_ids=assigned.get(row["id"], [])) for row in rows]


def task(db: sqlite3.Connection, task_id: int) -> Task | None:
    row = db.execute(f"SELECT {TASK_COLUMNS} FROM tasks WHERE id = ?", (task_id,)).fetchone()
    if row is None:
        return None
    ids = db.execute("SELECT gpu_id FROM gpu_allocations WHERE task_id = ? ORDER BY gpu_id", (task_id,))
    return Task(**dict(row), gpu_ids=[entry[0] for entry in ids])


def free_gpu_ids(db: sqlite3.Connection) -> dict[str, set[int]]:
    free = {node: set(range(capacity)) for node, capacity in NODE_CAPACITIES.items()}
    for node, gpu_id in db.execute("SELECT node_id, gpu_id FROM gpu_allocations"):
        if node not in free or gpu_id not in free[node]:
            raise RuntimeError(f"Invalid allocation for {node} GPU {gpu_id}")
        free[node].remove(gpu_id)
    return free


def nodes(db: sqlite3.Connection, policy: SchedulingPolicy) -> list[Node]:
    free = free_gpu_ids(db)
    head = db.execute("SELECT gpu_count FROM tasks WHERE status = 'QUEUED' ORDER BY id LIMIT 1").fetchone()
    available = free if head is None else backfill_slots(free, NODE_CAPACITIES, head[0], policy)
    return [
        Node(
            node_id=name, capacity=capacity, used=capacity - len(free[name]),
            free=len(free[name]), available_to_new=len(available[name]),
        )
        for name, capacity in NODE_CAPACITIES.items()
    ]


def enqueue(db: sqlite3.Connection, request: TaskCreate) -> int:
    return db.execute(
        "INSERT INTO tasks (name, gpu_count, created_at) VALUES (?, ?, ?)",
        (request.name, request.gpu_count, now()),
    ).lastrowid


def queue(db: sqlite3.Connection) -> list[tuple[int, int]]:
    return [(row["id"], row["gpu_count"]) for row in db.execute(
        "SELECT id, gpu_count FROM tasks WHERE status = 'QUEUED' ORDER BY id"
    )]


def record_gpu_ids(db: sqlite3.Connection, task_id: int, node: str, gpu_ids: tuple[int, ...]) -> None:
    db.executemany(
        "INSERT INTO gpu_allocations (node_id, gpu_id, task_id) VALUES (?, ?, ?)",
        [(node, gpu_id, task_id) for gpu_id in gpu_ids],
    )


def allocate(db: sqlite3.Connection, task_id: int, node: str, gpu_ids: tuple[int, ...]) -> None:
    updated = db.execute(
        "UPDATE tasks SET status = 'RUNNING', node_id = ?, started_at = ? "
        "WHERE id = ? AND status = 'QUEUED'", (node, now(), task_id),
    )
    if updated.rowcount != 1:
        raise RuntimeError(f"Task {task_id} left the queue during allocation")
    record_gpu_ids(db, task_id, node, gpu_ids)


def finish(db: sqlite3.Connection, previous: Task, target: TaskStatus) -> None:
    updated = db.execute(
        "UPDATE tasks SET status = ?, node_id = NULL, finished_at = ? WHERE id = ? AND status = ?",
        (target, now(), previous.id, previous.status),
    )
    if updated.rowcount != 1:
        raise RuntimeError(f"Task {previous.id} changed during transition")
    db.execute("DELETE FROM gpu_allocations WHERE task_id = ?", (previous.id,))
