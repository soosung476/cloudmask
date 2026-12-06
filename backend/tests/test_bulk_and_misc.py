import asyncio
from pathlib import Path

from sqlalchemy import create_engine, inspect

from app.core.database import Base, normalize_db_url
from app.migrate import migrate
from app.models import entities  # noqa: F401

API = "/api/v1"


def test_bulk_playback_updates_all_zones_and_syncs_kiosks(client, api):
    owner = api.signup()
    h = owner["headers"]
    second = client.post(f"{API}/zones", headers=h, json={"name": "2번 상담실"}).json()
    reg = api.paired_kiosk(h, second["id"])

    with client.websocket_connect(f"/ws/kiosk?token={reg['device_token']}") as kiosk:
        assert kiosk.receive_json()["type"] == "STATE_SYNC"
        with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as remote:
            res = client.post(f"{API}/zones/bulk/playback", headers=h, json={"is_playing": False})
            assert res.status_code == 200
            zones = res.json()
            assert len(zones) == 2
            assert all(z["is_playing"] is False for z in zones)

            sync = kiosk.receive_json()
            assert sync["type"] == "STATE_SYNC"
            assert sync["zone"]["id"] == second["id"] and sync["zone"]["is_playing"] is False
            remote_msgs = [remote.receive_json() for _ in range(2)]
            assert {m["zone"]["id"] for m in remote_msgs} == {z["id"] for z in zones}

    assert all(z["is_playing"] is False for z in api.zones(h))
    res = client.post(f"{API}/zones/bulk/playback", headers=h, json={"is_playing": True})
    assert all(z["is_playing"] is True for z in res.json())
    assert client.post(f"{API}/zones/bulk/playback", headers=h, json={}).status_code == 422


def test_zone_patch_ignores_explicit_nulls(client, api):
    owner = api.signup()
    zone_id = api.first_zone_id(owner["headers"])
    res = client.patch(f"{API}/zones/{zone_id}", headers=owner["headers"], json={"masking_level": None, "name": "새 이름"})
    assert res.status_code == 200
    assert res.json()["masking_level"] == 65 and res.json()["name"] == "새 이름"


def test_solo_zone_limit_and_fft(client, api):
    owner = api.signup()
    h = owner["headers"]
    zone_id = api.first_zone_id(h)
    assert api.issue_key(h, plan_tier="solo").status_code == 200
    assert client.post(f"{API}/zones", headers=h, json={"name": "2번"}).status_code == 403
    assert client.patch(f"{API}/zones/{zone_id}", headers=h, json={"fft_enabled": True}).status_code == 403


def test_normalize_db_url():
    assert normalize_db_url("postgres://u:p@h/db") == "postgresql+psycopg://u:p@h/db"
    assert normalize_db_url("postgresql://u:p@h/db") == "postgresql+psycopg://u:p@h/db"
    assert normalize_db_url("postgresql+psycopg://u:p@h/db") == "postgresql+psycopg://u:p@h/db"
    assert normalize_db_url("sqlite+aiosqlite:///x.db") == "sqlite+aiosqlite:///x.db"


def test_sqlite_foreign_keys_enforced(client, api):
    from sqlalchemy import text

    async def _pragma(session):
        return (await session.execute(text("PRAGMA foreign_keys"))).scalar_one()

    assert api.db(_pragma) == 1


def _columns(db_path: Path) -> dict[str, set[str]]:
    engine = create_engine(f"sqlite:///{db_path}")
    try:
        insp = inspect(engine)
        return {t: {c["name"] for c in insp.get_columns(t)} for t in insp.get_table_names()}
    finally:
        engine.dispose()


def _expected() -> dict[str, set[str]]:
    return {t.name: {c.name for c in t.columns} for t in Base.metadata.sorted_tables}


def test_alembic_migrations_match_models(tmp_path):
    db = tmp_path / "migrated.db"
    migrate(f"sqlite+aiosqlite:///{db}")
    cols = _columns(db)
    assert "alembic_version" in cols
    for table, expected in _expected().items():
        assert cols[table] == expected, table


def test_migrate_adopts_legacy_create_all_database(tmp_path):
    from sqlalchemy.ext.asyncio import create_async_engine

    db = tmp_path / "legacy.db"
    url = f"sqlite+aiosqlite:///{db}"

    async def _legacy():
        engine = create_async_engine(url)
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        await engine.dispose()

    asyncio.run(_legacy())
    migrate(url)  # must not fail with "table already exists"
    cols = _columns(db)
    assert "alembic_version" in cols
    assert "cancel_at_period_end" in cols["subscriptions"]
