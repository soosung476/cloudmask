import asyncio
import json
import logging
from contextlib import asynccontextmanager, suppress
from datetime import datetime, timezone
from pathlib import Path

import anyio
from fastapi import FastAPI, Query, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import selectinload

from app.api.serializers import paired_device_id, zone_sync_payload
from app.api.v1.routes import router as v1_router
from app.core.config import settings
from app.core.database import AsyncSessionLocal, check_db, engine, init_db
from app.core.security import decode_access_token, hash_device_token
from app.models.entities import Clinic, KioskDevice, Zone, utcnow
from app.schemas.dto import ZoneUpdate
from app.services.plans import effective_tier, get_plan_config
from app.services.scheduler import run_scheduler_loop
from app.ws.manager import AUDIO_STATES, WS_CLOSE_UNAUTHORIZED, WS_CLOSE_UNPAIRED, ws_manager

logger = logging.getLogger("cloudmask")


@asynccontextmanager
async def lifespan(_: FastAPI):
    Path(settings.upload_dir).mkdir(parents=True, exist_ok=True)
    await init_db()
    scheduler_task: asyncio.Task | None = None
    if settings.enable_background_scheduler:
        scheduler_task = asyncio.create_task(
            run_scheduler_loop(settings.scheduler_interval_seconds), name="cloudmask-scheduler"
        )
    try:
        yield
    finally:
        if scheduler_task is not None:
            scheduler_task.cancel()
            with suppress(asyncio.CancelledError):
                await scheduler_task
        await engine.dispose()


app = FastAPI(title=settings.app_name, version="0.2.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origin_list,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class SecureStaticFiles(StaticFiles):
    """Static uploads with headers that stop content sniffing / script execution."""

    async def get_response(self, path, scope):  # type: ignore[override]
        response = await super().get_response(path, scope)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Content-Security-Policy"] = "default-src 'none'; img-src 'self' data:; sandbox"
        return response


Path(settings.upload_dir).mkdir(parents=True, exist_ok=True)
app.mount("/uploads", SecureStaticFiles(directory=settings.upload_dir), name="uploads")
app.include_router(v1_router)


@app.get("/health")
async def health() -> JSONResponse:
    db_ok = await check_db()
    return JSONResponse(
        status_code=200 if db_ok else 503,
        content={
            "status": "ok" if db_ok else "degraded",
            "service": "cloudmask-api",
            "database": "ok" if db_ok else "unavailable",
        },
    )


# ── WebSocket helpers ─────────────────────────────────────────────────────────


async def _reject_ws(websocket: WebSocket, reason: str = "") -> None:
    """Reject with a real 4401 close frame.

    Closing *before* accept makes Uvicorn answer the upgrade with HTTP 403, which browsers
    surface only as close code 1006 — clients could not tell "token revoked → re-register"
    apart from a network blip. Accepting first lets the 4401 frame reach the client.
    """
    try:
        await websocket.accept()
        await websocket.close(code=WS_CLOSE_UNAUTHORIZED, reason=reason)
    except (WebSocketDisconnect, RuntimeError):  # client already gone
        pass


def _parse_ws_message(message: dict) -> tuple[bool, object]:
    """Returns (ok, parsed_json_or_None) for a raw ASGI websocket.receive message."""
    raw = message.get("text")
    if raw is None and message.get("bytes") is not None:
        try:
            raw = message["bytes"].decode("utf-8")
        except UnicodeDecodeError:
            return False, None
    if raw is None:
        return False, None
    try:
        return True, json.loads(raw)
    except (ValueError, TypeError):
        return False, None


async def _load_zone_with_clinic(db, zone_id: str, clinic_id: str | None = None) -> tuple[Zone | None, Clinic | None]:
    stmt = (
        select(Zone)
        .options(selectinload(Zone.kiosk_device), selectinload(Zone.schedules))
        .where(Zone.id == zone_id)
        .execution_options(populate_existing=True)
    )
    if clinic_id:
        stmt = stmt.where(Zone.clinic_id == clinic_id)
    zone = (await db.execute(stmt)).scalar_one_or_none()
    if zone is None:
        return None, None
    clinic = (
        await db.execute(
            select(Clinic).options(selectinload(Clinic.subscription)).where(Clinic.id == zone.clinic_id)
        )
    ).scalar_one_or_none()
    return zone, clinic


# ── Kiosk socket ──────────────────────────────────────────────────────────────


async def _handle_kiosk_heartbeat(websocket: WebSocket, device_id: str, msg: dict) -> bool:
    """Process a HEARTBEAT. Returns False if the socket must be closed (device revoked)."""
    audio_state = msg.get("audio_state") if msg.get("audio_state") in AUDIO_STATES else None
    fft_active = msg.get("fft_active") if isinstance(msg.get("fft_active"), bool) else None
    is_playing = msg.get("is_playing") if isinstance(msg.get("is_playing"), bool) else None

    zone_id: str | None = None
    clinic_id: str | None = None
    zone_playing: bool | None = None
    async with AsyncSessionLocal() as db:
        dev = (await db.execute(select(KioskDevice).where(KioskDevice.id == device_id))).scalar_one_or_none()
        if dev is None or dev.status == "revoked":
            return False
        dev.last_seen_at = utcnow()
        if dev.status == "paired" and dev.zone_id:
            zone = (await db.execute(select(Zone).where(Zone.id == dev.zone_id))).scalar_one_or_none()
            if zone is not None:
                zone_id, clinic_id, zone_playing = zone.id, zone.clinic_id, zone.is_playing
        await db.commit()

    ws_manager.bind_kiosk(device_id, clinic_id, zone_id)
    ws_manager.update_kiosk_live(device_id, audio_state=audio_state, fft_active=fft_active, is_playing=is_playing)

    await websocket.send_json({"type": "HEARTBEAT_ACK", "server_time": datetime.now(timezone.utc).isoformat()})

    if zone_id and clinic_id:
        await ws_manager.broadcast_to_remotes(
            clinic_id,
            ws_manager.device_status_message(
                zone_id=zone_id,
                device_id=device_id,
                paired=True,
                online=True,
                is_playing=is_playing if is_playing is not None else zone_playing,
            ),
        )
    return True


@app.websocket("/ws/kiosk")
async def kiosk_ws(websocket: WebSocket, token: str = Query(...)) -> None:
    token_hash = hash_device_token(token)
    loaded: tuple[Clinic, Zone] | None = None
    clinic_id: str | None = None
    zone_id: str | None = None
    zone_playing = False

    async with AsyncSessionLocal() as db:
        device = (
            await db.execute(select(KioskDevice).where(KioskDevice.device_token_hash == token_hash))
        ).scalar_one_or_none()
        if not device or device.status == "revoked":
            await _reject_ws(websocket, "invalid or revoked device token")
            return
        device_id = device.id
        if device.status == "paired" and device.zone_id:
            zone, clinic = await _load_zone_with_clinic(db, device.zone_id)
            if zone is not None and clinic is not None:
                clinic_id, zone_id, zone_playing = clinic.id, zone.id, zone.is_playing
                loaded = (clinic, zone)

    await ws_manager.connect_kiosk(device_id, websocket, clinic_id=clinic_id, zone_id=zone_id)

    try:
        if loaded is not None and clinic_id and zone_id:
            clinic, zone = loaded
            payload = zone_sync_payload(clinic, zone, effective_tier(clinic.subscription))
            await ws_manager.send_to_kiosk(device_id, {"type": "STATE_SYNC", **payload})
            await ws_manager.broadcast_to_remotes(
                clinic_id,
                ws_manager.device_status_message(zone_id, device_id, paired=True, online=True, is_playing=zone_playing),
            )

        while True:
            message = await websocket.receive()
            if message.get("type") == "websocket.disconnect":
                break
            ok, msg = _parse_ws_message(message)
            if not ok or not isinstance(msg, dict):
                continue
            if msg.get("type") == "HEARTBEAT":
                if not await _handle_kiosk_heartbeat(websocket, device_id, msg):
                    # Revoked out-of-band: unregister quietly and close.
                    ws_manager.disconnect_kiosk(device_id, websocket)
                    await ws_manager._safe_close(websocket, WS_CLOSE_UNPAIRED, "device revoked")
                    break
    except (WebSocketDisconnect, RuntimeError):
        pass
    except Exception:  # pragma: no cover - defensive: never leak a registered dead socket
        logger.exception("Kiosk socket error")
    finally:
        state = ws_manager.disconnect_kiosk(device_id, websocket)
        if state is not None:
            with anyio.CancelScope(shield=True):
                await _broadcast_kiosk_offline(device_id, state)


async def _current_pairing(device_id: str) -> tuple[str | None, str | None]:
    """(clinic_id, zone_id) the device is paired to *right now* according to the DB."""
    async with AsyncSessionLocal() as db:
        row = (
            await db.execute(
                select(KioskDevice.status, Zone.id, Zone.clinic_id)
                .join(Zone, Zone.id == KioskDevice.zone_id)
                .where(KioskDevice.id == device_id)
            )
        ).first()
    if row is None or row[0] != "paired":
        return None, None
    return row[2], row[1]


async def _broadcast_kiosk_offline(device_id: str, state) -> None:
    """Tell remotes a kiosk went offline — only if it is still the zone's paired device.

    The in-memory binding may be stale (unpaired/revoked/re-paired via another request), so the
    DB is the source of truth; a stale socket must never report `paired: True` for a zone that
    is now unpaired or owned by a different kiosk.
    """
    try:
        clinic_id, zone_id = await _current_pairing(device_id)
    except SQLAlchemyError:  # pragma: no cover - DB outage while a socket closes
        logger.exception("Could not resolve kiosk pairing on disconnect")
        return
    if not clinic_id or not zone_id:
        return
    await ws_manager.broadcast_to_remotes(
        clinic_id,
        {
            "type": "DEVICE_STATUS",
            "zone_id": zone_id,
            "paired": True,
            "online": False,
            "is_playing": False,
            "audio_state": "unknown",
            "fft_active": False,
        },
    )


# ── Remote socket ─────────────────────────────────────────────────────────────


def _command_error(detail: str, code: str, request_id=None, zone_id=None) -> dict:
    # request_id / zone_id are always present (possibly null) so clients can rely on the shape.
    return {"type": "COMMAND_ERROR", "request_id": request_id, "zone_id": zone_id, "detail": detail, "code": code}


def _validation_detail(exc: ValidationError) -> str:
    parts = []
    for err in exc.errors():
        loc = ".".join(str(p) for p in err.get("loc", ())) or "patch"
        parts.append(f"{loc}: {err.get('msg', 'invalid')}")
    return "; ".join(parts) or "잘못된 요청입니다."


async def _handle_remote_command(websocket: WebSocket, clinic_id: str, msg: dict) -> None:
    request_id = msg.get("request_id")
    if not isinstance(request_id, (str, int)) or isinstance(request_id, bool):
        request_id = None
    zone_id = msg.get("zone_id")
    if not isinstance(zone_id, str) or not zone_id:
        await websocket.send_json(_command_error("zone_id가 필요합니다.", "invalid_zone_id", request_id))
        return
    patch = msg.get("patch")
    if not isinstance(patch, dict):
        await websocket.send_json(_command_error("patch 객체가 필요합니다.", "invalid_patch", request_id, zone_id))
        return
    try:
        changes = ZoneUpdate.model_validate(patch).changes()
    except ValidationError as exc:
        await websocket.send_json(_command_error(_validation_detail(exc), "validation_error", request_id, zone_id))
        return

    async with AsyncSessionLocal() as db:
        zone, clinic = await _load_zone_with_clinic(db, zone_id, clinic_id)
        if zone is None or clinic is None:
            await websocket.send_json(_command_error("존을 찾을 수 없습니다.", "zone_not_found", request_id, zone_id))
            return
        tier = effective_tier(clinic.subscription)
        if changes.get("fft_enabled") is True and not get_plan_config(tier).local_fft:
            await websocket.send_json(
                _command_error(
                    "선택적 로컬 FFT 감응 모드는 Clinic 플랜에서 지원됩니다.", "plan_forbidden", request_id, zone_id
                )
            )
            return
        for key, value in changes.items():
            setattr(zone, key, value)
        try:
            await db.commit()
        except SQLAlchemyError:
            await db.rollback()
            logger.exception("Failed to apply remote zone command")
            await websocket.send_json(_command_error("저장에 실패했습니다.", "db_error", request_id, zone_id))
            return
        zone, clinic = await _load_zone_with_clinic(db, zone_id, clinic_id)
        if zone is None or clinic is None:  # deleted concurrently
            await websocket.send_json(_command_error("존을 찾을 수 없습니다.", "zone_not_found", request_id, zone_id))
            return
        payload = zone_sync_payload(clinic, zone, tier)
        device_id = paired_device_id(zone)

    await ws_manager.broadcast_zone_state(clinic_id, device_id, payload["zone"], payload["clinic"], payload["schedules"])
    await websocket.send_json({"type": "COMMAND_ACK", "request_id": request_id, "zone_id": zone_id, "zone": payload["zone"]})


@app.websocket("/ws/remote")
async def remote_ws(websocket: WebSocket, token: str = Query(...)) -> None:
    payload = decode_access_token(token)
    if not payload or not payload.get("clinic_id") or not payload.get("sub"):
        await _reject_ws(websocket, "invalid access token")
        return
    clinic_id = str(payload["clinic_id"])
    async with AsyncSessionLocal() as db:
        owned = (
            await db.execute(select(Clinic.id).where(Clinic.id == clinic_id, Clinic.owner_id == str(payload["sub"])))
        ).scalar_one_or_none()
    if not owned:
        await _reject_ws(websocket, "clinic access denied")
        return

    await ws_manager.connect_remote(clinic_id, websocket)
    try:
        while True:
            message = await websocket.receive()
            if message.get("type") == "websocket.disconnect":
                break
            ok, msg = _parse_ws_message(message)
            if not ok:
                await websocket.send_json(_command_error("잘못된 JSON 메시지입니다.", "invalid_json"))
                continue
            if not isinstance(msg, dict):
                await websocket.send_json(_command_error("메시지는 JSON 객체여야 합니다.", "invalid_message"))
                continue
            msg_type = msg.get("type")
            if msg_type == "COMMAND_UPDATE_ZONE":
                await _handle_remote_command(websocket, clinic_id, msg)
            elif msg_type == "PING":
                await websocket.send_json({"type": "PONG", "server_time": datetime.now(timezone.utc).isoformat()})
            # Unknown message types are ignored for forward compatibility.
    except (WebSocketDisconnect, RuntimeError):
        pass
    except Exception:  # pragma: no cover - defensive
        logger.exception("Remote socket error")
    finally:
        ws_manager.disconnect_remote(clinic_id, websocket)
