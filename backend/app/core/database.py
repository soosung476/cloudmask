import logging
from collections.abc import AsyncGenerator

from sqlalchemy import event, inspect, text
from sqlalchemy.engine import Connection
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase

from app.core.config import settings

logger = logging.getLogger("cloudmask.db")


def normalize_db_url(url: str) -> str:
    """Map common Postgres URL spellings onto the async psycopg driver."""
    url = url.strip()
    for prefix in ("postgres://", "postgresql://"):
        if url.startswith(prefix):
            return "postgresql+psycopg://" + url[len(prefix):]
    return url


# Backwards-compatible alias
_normalize_db_url = normalize_db_url

DATABASE_URL = normalize_db_url(settings.database_url)
IS_SQLITE = DATABASE_URL.startswith("sqlite")

engine = create_async_engine(
    DATABASE_URL,
    echo=False,
    pool_pre_ping=True,
)


if IS_SQLITE:

    @event.listens_for(engine.sync_engine, "connect")
    def _sqlite_enable_foreign_keys(dbapi_connection, _connection_record) -> None:  # pragma: no cover - trivial
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()


AsyncSessionLocal = async_sessionmaker(
    bind=engine,
    class_=AsyncSession,
    expire_on_commit=False,
)


class Base(DeclarativeBase):
    pass


async def get_db() -> AsyncGenerator[AsyncSession, None]:
    async with AsyncSessionLocal() as session:
        yield session


def _add_missing_sqlite_columns(conn: Connection) -> None:
    """Dev-only convenience: add newly introduced nullable/defaulted columns to an old SQLite file.

    Production databases are migrated with Alembic; this only keeps long-lived local
    `cloudmask.db` files usable after model additions such as `cancel_at_period_end`.
    """
    inspector = inspect(conn)
    existing_tables = set(inspector.get_table_names())
    for table in Base.metadata.sorted_tables:
        if table.name not in existing_tables:
            continue
        present = {col["name"] for col in inspector.get_columns(table.name)}
        for column in table.columns:
            if column.name in present:
                continue
            if not column.nullable and column.server_default is None:
                logger.warning("Cannot auto-add NOT NULL column %s.%s; run alembic.", table.name, column.name)
                continue
            col_type = column.type.compile(dialect=conn.dialect)
            ddl = f'ALTER TABLE "{table.name}" ADD COLUMN "{column.name}" {col_type}'
            if column.server_default is not None:
                arg = column.server_default.arg
                if isinstance(arg, str):
                    default_sql = "'" + arg.replace("'", "''") + "'"
                else:
                    default_sql = str(arg.compile(dialect=conn.dialect, compile_kwargs={"literal_binds": True}))
                ddl += f" DEFAULT {default_sql}"
                if not column.nullable:
                    ddl += " NOT NULL"
            conn.execute(text(ddl))
            logger.info("Added missing column %s.%s", table.name, column.name)


async def init_db() -> None:
    """Create tables for dev/test databases. Safe to call repeatedly."""
    from app.models import entities  # noqa: F401

    if not settings.db_auto_create:
        return
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
        if IS_SQLITE:
            await conn.run_sync(_add_missing_sqlite_columns)


async def check_db() -> bool:
    try:
        async with engine.connect() as conn:
            await conn.execute(text("SELECT 1"))
        return True
    except Exception:  # pragma: no cover - depends on infra failure
        logger.exception("Database health check failed")
        return False
