"""Alembic environment (async SQLAlchemy).

The target URL resolves in this order:
1. ``-x sqlalchemy.url=...`` on the command line
2. ``sqlalchemy.url`` in alembic.ini / Config.set_main_option (tests)
3. the application's ``DATABASE_URL`` setting
"""

import asyncio
from logging.config import fileConfig

from alembic import context
from sqlalchemy import pool
from sqlalchemy.engine import Connection
from sqlalchemy.ext.asyncio import async_engine_from_config

from app.core.config import settings
from app.core.database import Base, normalize_db_url
from app.models import entities  # noqa: F401  (registers tables on Base.metadata)

config = context.config

if config.config_file_name is not None and config.attributes.get("configure_logger", True):
    fileConfig(config.config_file_name, disable_existing_loggers=False)

target_metadata = Base.metadata


def _escape_percent(value: str) -> str:
    return value.replace("%", "%%")


def _database_url() -> str:
    url = context.get_x_argument(as_dictionary=True).get("sqlalchemy.url") or config.get_main_option("sqlalchemy.url")
    return normalize_db_url(url or settings.database_url)


def run_migrations_offline() -> None:
    url = _database_url()
    context.configure(
        url=url,
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
        compare_type=True,
        render_as_batch=url.startswith("sqlite"),
    )
    with context.begin_transaction():
        context.run_migrations()


def _do_run_migrations(connection: Connection) -> None:
    context.configure(
        connection=connection,
        target_metadata=target_metadata,
        compare_type=True,
        render_as_batch=connection.dialect.name == "sqlite",
    )
    with context.begin_transaction():
        context.run_migrations()


async def run_migrations_online() -> None:
    url = _database_url()
    # Alembic's Config is a ConfigParser: '%' (e.g. URL-encoded passwords) must be escaped as '%%'
    # before being stored, otherwise reading the section raises InterpolationSyntaxError.
    config.set_main_option("sqlalchemy.url", _escape_percent(url))
    section = config.get_section(config.config_ini_section, {})
    section["sqlalchemy.url"] = url
    connectable = async_engine_from_config(section, prefix="sqlalchemy.", poolclass=pool.NullPool)
    async with connectable.connect() as connection:
        await connection.run_sync(_do_run_migrations)
    await connectable.dispose()


if context.is_offline_mode():
    run_migrations_offline()
else:
    asyncio.run(run_migrations_online())
