from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
DATABASE_PATH = APP_DIR.parent / "data" / "app.db"
NODE_CAPACITIES = {"node-a": 4, "node-b": 2}
