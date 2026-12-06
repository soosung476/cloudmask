"""Apply Alembic migrations: `python -m app.migrate`.

Databases created before Alembic was introduced (via `Base.metadata.create_all`) have tables
but no `alembic_version`; those are stamped at the initial revision before upgrading.
"""

import asyncio
import sys
from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy import inspect
from sqlalchemy.ext.asyncio import create_async_engine

from app.core.config import settings
from app.core.database import normalize_db_url

BACKEND_ROOT = Path(__file__).resolve().parents[1]
INITIAL_REVISION = "0001_initial"


def escape_for_configparser(value: str) -> str:
    """Alembic stores options in a ConfigParser that treats '%' as interpolation syntax.

    URL-encoded passwords (e.g. ``p%40ss``) would otherwise raise ``InterpolationSyntaxError``.
    """
    return value.replace("%", "%%")


def alembic_config(database_url: str | None = None) -> Config:
    cfg = Config(str(BACKEND_ROOT / "alembic.ini"))
    cfg.set_main_option("script_location", escape_for_configparser(str(BACKEND_ROOT / "alembic")))
    cfg.set_main_option(
        "sqlalchemy.url",
        escape_for_configparser(normalize_db_url(database_url or settings.database_url)),
    )
    return cfg


async def _schema_state(url: str) -> tuple[bool, bool]:
    engine = create_async_engine(url)
    try:
        async with engine.connect() as conn:
            tables = await conn.run_sync(lambda sync_conn: set(inspect(sync_conn).get_table_names()))
    finally:
        await engine.dispose()
    return "alembic_version" in tables, "users" in tables


def migrate(database_url: str | None = None) -> None:
    url = normalize_db_url(database_url or settings.database_url)
    cfg = alembic_config(url)
    has_version, has_tables = asyncio.run(_schema_state(url))
    if has_tables and not has_version:
        command.stamp(cfg, INITIAL_REVISION)
    command.upgrade(cfg, "head")


def main() -> int:
    migrate()
    return 0


if __name__ == "__main__":
    sys.exit(main())
