"""
Dropzyy 1 - Database Configuration
SQLite engine setup using SQLAlchemy
"""
import os
from sqlalchemy import create_engine, event
from sqlalchemy.ext.declarative import declarative_base
from sqlalchemy.orm import sessionmaker

def _resolve_sqlite_db_path() -> str:
    """Return writable SQLite path, falling back to temp dir on read-only containers (e.g. Vercel)."""
    import tempfile
    base_dir = os.path.dirname(os.path.abspath(__file__))
    primary_path = os.path.join(base_dir, "dropzyy.db")
    try:
        if os.path.exists(primary_path):
            with open(primary_path, "a+b"):
                pass
            return primary_path
        probe_path = os.path.join(base_dir, ".dropzyy_write_probe")
        with open(probe_path, "wb") as f:
            f.write(b"1")
        os.remove(probe_path)
        return primary_path
    except Exception:
        return os.path.join(tempfile.gettempdir(), "dropzyy.db")

def _resolve_database_url() -> str:
    """Use SQLite (preserving Render/MongoDB architecture) and ignore unsupported postgres DATABASE_URL."""
    test_url = os.getenv("DROPZYY_TEST_DATABASE_URL", "").strip()
    if test_url:
        return test_url
    env_url = os.getenv("DATABASE_URL", "").strip()
    if env_url:
        if env_url.startswith("sqlite:///"):
            return env_url
        print("[DB NOTICE] Ignoring non-SQLite DATABASE_URL (no SQL driver / Dropzyy uses MongoDB Atlas + SQLite cache).")
    return f"sqlite:///{_resolve_sqlite_db_path()}"

DB_PATH = _resolve_sqlite_db_path()
SQLALCHEMY_DATABASE_URL = _resolve_database_url()

_engine_kwargs = {"check_same_thread": False} if SQLALCHEMY_DATABASE_URL.startswith("sqlite") else {}
engine = create_engine(
    SQLALCHEMY_DATABASE_URL, connect_args=_engine_kwargs
)

if SQLALCHEMY_DATABASE_URL.startswith("sqlite"):
    @event.listens_for(engine, "connect")
    def _set_sqlite_pragmas(dbapi_connection, _connection_record):
        """Enable WAL mode and busy timeout so concurrent reads do not block on checkout writes."""
        try:
            cursor = dbapi_connection.cursor()
            cursor.execute("PRAGMA journal_mode=WAL;")
            cursor.execute("PRAGMA synchronous=NORMAL;")
            cursor.execute("PRAGMA busy_timeout=5000;")
            cursor.close()
        except Exception:
            pass

SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
Base = declarative_base()

def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
