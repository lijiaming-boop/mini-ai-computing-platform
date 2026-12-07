import os
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
DATABASE_PATH = APP_DIR.parent / "data" / "platform.sqlite3"
NODE_CAPACITIES = {"node-a": 4, "node-b": 2}


def database_path() -> Path:
    configured = os.environ.get("PLATFORM_DB_PATH")
    if configured:
        return (APP_DIR.parent / Path(configured).expanduser()).resolve()

    legacy = DATABASE_PATH.with_name("app.db")
    if not DATABASE_PATH.exists() and legacy.is_file():
        return legacy
    return DATABASE_PATH
