import os
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
DATABASE_PATH = APP_DIR.parent / "data" / "platform.sqlite3"
NODE_CAPACITIES = {"node-a": 4, "node-b": 2}


def configured_database() -> Path | str:
    url = os.environ.get("PLATFORM_DATABASE_URL")
    if url is None:
        return database_path()
    if not url.startswith(("postgresql://", "postgres://")):
        raise ValueError("PLATFORM_DATABASE_URL must be a PostgreSQL URL")
    return url


def database_path() -> Path:
    configured = os.environ.get("PLATFORM_DB_PATH")
    if configured:
        return (APP_DIR.parent / Path(configured).expanduser()).resolve()

    legacy = DATABASE_PATH.with_name("app.db")
    if not DATABASE_PATH.exists() and legacy.is_file():
        return legacy
    return DATABASE_PATH
