import asyncio
import json
import logging
import math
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

from app.api.serializers import filter_calibration_profile, paired_device_id, zone_sync_payload
from app.api.v1.routes import router as v1_router
from app.core.config import settings
from app.core.database import AsyncSessionLocal, check_db, engine, init_db
from app.core.security import decode_access_token, hash_device_token
from app.models.entities import Clinic, KioskDevice, Zone, utcnow
from app.schemas.dto import RoomCalibrationProfileDto, ZoneUpdate
from app.services.plans import effective_tier, get_plan_config
from app.services.scheduler import run_scheduler_loop
from app.ws.manager import (
    AUDIO_STATES,
    WS_CLOSE_UNAUTHORIZED,
    WS_CLOSE_UNPAIRED,
    CalibrationSession,
    ws_manager,
)

logger = logging.getLogger("cloudmask")

# Room Calibration AI relay (docs/ROOM_CALIBRATION_AI_DESIGN.md §6.5).
CALIBRATION_MODES = ("single", "dual")
CALIBRATION_STAGES = frozenset(
    {
        "awaiting_mic",
        "pilot",
        "measuring_ambient",
        "measuring_sweep",
        "awaiting_room_placement",
        "measuring_leakage",
        "solving",
        "preview_ab_tuning",
        "applied",
        "cancelled",
        "error",
    }
)
CALIBRATION_TERMINAL_STAGES = frozenset({"applied", "cancelled", "error"})
CALIBRATION_DETAIL_MAX_CHARS = 240
CALIBRATION_PROBE_DURATION_MS = 6000
# Raw frame cap enforced before JSON parsing (calibration profiles are ≤ 8 KB serialized).
WS_MAX_MESSAGE_BYTES = 65536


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
    """Parse a raw ASGI websocket.receive message.

    Returns `(True, parsed_json)` or `(False, error_code)` where error_code is
    "message_too_large" (checked on the raw size *before* decoding/parsing) or "invalid_json".
    """
    raw = message.get("text")
    data = message.get("bytes")
    if raw is not None:
        # A str of n chars is ≥ n UTF-8 bytes; only encode when it could be close to the cap.
        if len(raw) > WS_MAX_MESSAGE_BYTES or (
            len(raw) * 4 > WS_MAX_MESSAGE_BYTES and len(raw.encode("utf-8")) > WS_MAX_MESSAGE_BYTES
        ):
            return False, "message_too_large"
    elif data is not None:
        if len(data) > WS_MAX_MESSAGE_BYTES:
            return False, "message_too_large"
        try:
            raw = data.decode("utf-8")
        except UnicodeDecodeError:
            return False, "invalid_json"
    if raw is None:
        return False, "invalid_json"
    try:
        return True, json.loads(raw)
    except (ValueError, TypeError, RecursionError):
        return False, "invalid_json"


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
            elif msg.get("type") == "CALIBRATION_STATUS":
                await _handle_kiosk_calibration_status(device_id, msg)
            elif msg.get("type") == "CALIBRATION_RESULT":
                await _handle_kiosk_calibration_result(device_id, msg)
    except (WebSocketDisconnect, RuntimeError):
        pass
    except Exception:  # pragma: no cover - defensive: never leak a registered dead socket
        logger.exception("Kiosk socket error")
    finally:
        state = ws_manager.disconnect_kiosk(device_id, websocket)
        if state is not None:
            with anyio.CancelScope(shield=True):
                for session in ws_manager.cancel_calibrations_for_device(device_id):
                    await ws_manager.announce_calibration_cancelled(
                        session, "kiosk_disconnected", notify_kiosk=False
                    )
                await _broadcast_kiosk_offline(device_id, state)


async def _kiosk_calibration_session(device_id: str, msg: dict) -> CalibrationSession | None:
    """Active, unexpired session this kiosk legitimately owns; None for spoofed/stale messages."""
    await ws_manager.sweep_expired_calibrations()  # expired sessions are announced, not silently dropped
    live = ws_manager.kiosk_live(device_id)
    if live is None or not live.zone_id or not live.clinic_id:
        return None
    session_id = msg.get("session_id")
    if not isinstance(session_id, str) or not session_id:
        return None
    session = ws_manager.get_calibration(live.zone_id, session_id)
    if session is None or session.device_id != device_id or session.clinic_id != live.clinic_id:
        return None
    return session


def _clamp_progress(value) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return max(0, min(100, round(value)))


async def _handle_kiosk_calibration_status(device_id: str, msg: dict) -> None:
    session = await _kiosk_calibration_session(device_id, msg)
    if session is None:
        return
    stage = msg.get("stage")
    progress = _clamp_progress(msg.get("progress", 0))
    if not isinstance(stage, str) or stage not in CALIBRATION_STAGES or progress is None:
        return
    detail = msg.get("detail")
    detail = detail[:CALIBRATION_DETAIL_MAX_CHARS] if isinstance(detail, str) else None

    ws_manager.touch_calibration(session.zone_id, session.session_id)
    session.stage = stage
    await ws_manager.broadcast_to_remotes(
        session.clinic_id,
        {
            "type": "CALIBRATION_STATUS",
            "zone_id": session.zone_id,
            "session_id": session.session_id,
            "stage": stage,
            "progress": progress,
            "detail": detail,
        },
    )
    if session.mode == "dual" and stage == "measuring_leakage" and not session.probe_sent:
        # Mode B: the phone that confirmed room placement plays the LTASS probe — exactly once per
        # leakage round, however many 250 ms progress ticks the kiosk reports in this stage.
        session.probe_sent = True
        try:
            await session.remote_ws.send_json(
                {
                    "type": "CALIBRATION_PLAY_PROBE",
                    "zone_id": session.zone_id,
                    "session_id": session.session_id,
                    "duration_ms": CALIBRATION_PROBE_DURATION_MS,
                }
            )
        except Exception:  # initiating remote vanished; its own handler cleans up
            logger.info("Could not deliver CALIBRATION_PLAY_PROBE for zone %s", session.zone_id)
    if stage in CALIBRATION_TERMINAL_STAGES:
        ws_manager.cancel_calibration(session.zone_id, session.session_id)


async def _handle_kiosk_calibration_result(device_id: str, msg: dict) -> None:
    session = await _kiosk_calibration_session(device_id, msg)
    if session is None:
        return
    try:
        dto = RoomCalibrationProfileDto.model_validate(msg.get("draft_profile"))
        valid = dto.mode == session.mode
    except ValidationError:
        valid = False
    if not valid:
        if ws_manager.cancel_calibration(session.zone_id, session.session_id) is not None:
            await ws_manager.announce_calibration_cancelled(session, "invalid_profile")
        return

    try:
        async with AsyncSessionLocal() as db:
            clinic = (
                await db.execute(
                    select(Clinic).options(selectinload(Clinic.subscription)).where(Clinic.id == session.clinic_id)
                )
            ).scalar_one_or_none()
            tier = effective_tier(clinic.subscription) if clinic is not None else "expired"
    except SQLAlchemyError:  # pragma: no cover - DB outage
        logger.exception("Could not resolve tier for calibration result")
        return
    filtered = filter_calibration_profile(dto.model_dump(mode="json"), tier)

    # The session stays alive for A/B preview & tuning until committed via PUT or cancelled.
    ws_manager.touch_calibration(session.zone_id, session.session_id)
    await ws_manager.broadcast_to_remotes(
        session.clinic_id,
        {
            "type": "CALIBRATION_RESULT",
            "zone_id": session.zone_id,
            "session_id": session.session_id,
            "draft_profile": filtered,
        },
    )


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


def _command_error(detail: str, code: str, request_id=None, zone_id=None, session_id: str | None = None) -> dict:
    # request_id / zone_id are always present (possibly null) so clients can rely on the shape.
    payload = {"type": "COMMAND_ERROR", "request_id": request_id, "zone_id": zone_id, "detail": detail, "code": code}
    if session_id:
        # Calibration errors echo the session they refer to so a stale ABORT/PREVIEW error can
        # never be mistaken for a failure of a newer live session.
        payload["session_id"] = session_id
    return payload


def _msg_session_id(msg: dict) -> str | None:
    session_id = msg.get("session_id")
    return session_id if isinstance(session_id, str) and session_id else None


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


def _request_id(msg: dict):
    request_id = msg.get("request_id")
    if not isinstance(request_id, (str, int)) or isinstance(request_id, bool):
        return None
    return request_id


async def _remote_calibration_session(
    websocket: WebSocket, clinic_id: str, msg: dict, request_id, require_session_id: bool = True
) -> CalibrationSession | None:
    """Resolve the caller's active session or reply with COMMAND_ERROR. Never leaks other tenants'."""
    zone_id = msg.get("zone_id")
    if not isinstance(zone_id, str) or not zone_id:
        await websocket.send_json(
            _command_error("zone_id가 필요합니다.", "invalid_zone_id", request_id, session_id=_msg_session_id(msg))
        )
        return None
    session_id = msg.get("session_id")
    if session_id is not None and not isinstance(session_id, str):
        session_id = ""
    if require_session_id and not session_id:
        await websocket.send_json(_command_error("session_id가 필요합니다.", "invalid_session_id", request_id, zone_id))
        return None
    await ws_manager.sweep_expired_calibrations()
    session = ws_manager.get_calibration(zone_id, session_id)
    if session is None or session.clinic_id != clinic_id:
        await websocket.send_json(
            _command_error(
                "진행 중인 공간 보정 세션이 없습니다.", "session_not_found", request_id, zone_id, session_id or None
            )
        )
        return None
    return session


async def _handle_calibration_start(websocket: WebSocket, clinic_id: str, msg: dict) -> None:
    request_id = _request_id(msg)
    zone_id = msg.get("zone_id")
    if not isinstance(zone_id, str) or not zone_id:
        await websocket.send_json(_command_error("zone_id가 필요합니다.", "invalid_zone_id", request_id))
        return
    mode = msg.get("mode")
    if mode not in CALIBRATION_MODES:
        await websocket.send_json(
            _command_error("mode는 single 또는 dual이어야 합니다.", "validation_error", request_id, zone_id)
        )
        return

    async with AsyncSessionLocal() as db:
        zone, clinic = await _load_zone_with_clinic(db, zone_id, clinic_id)
        if zone is None or clinic is None:
            await websocket.send_json(_command_error("존을 찾을 수 없습니다.", "zone_not_found", request_id, zone_id))
            return
        cfg = get_plan_config(effective_tier(clinic.subscription))
        device_id = paired_device_id(zone)

    if not cfg.room_calibration_basic or (mode == "dual" and not cfg.room_calibration_dual):
        detail = (
            "듀얼 기기 벽 투과 실측(Mode B)은 Clinic 플랜에서 지원됩니다."
            if cfg.room_calibration_basic
            else "공간 맞춤 보정은 유료 플랜(Solo/Clinic)에서 지원됩니다."
        )
        await websocket.send_json(_command_error(detail, "plan_forbidden", request_id, zone_id))
        return
    live = ws_manager.kiosk_live(device_id)
    if not device_id or live is None or live.zone_id != zone_id:
        await websocket.send_json(
            _command_error("대기실 태블릿이 오프라인입니다.", "kiosk_offline", request_id, zone_id)
        )
        return

    await ws_manager.sweep_expired_calibrations()
    session, previous = ws_manager.start_calibration(clinic_id, zone_id, device_id, websocket, mode)
    if previous is not None:
        # Always ABORT the old session on its kiosk first (even the same device), so the kiosk
        # releases the old measurement before it receives the new CALIBRATION_START.
        await ws_manager.announce_calibration_cancelled(previous, "superseded")

    delivered = await ws_manager.send_to_kiosk(
        device_id,
        {"type": "CALIBRATION_START", "zone_id": zone_id, "session_id": session.session_id, "mode": mode},
    )
    if not delivered:
        # send_to_kiosk already announced kiosk_offline if it evicted a dead socket.
        if ws_manager.cancel_calibration(zone_id, session.session_id) is not None:
            await ws_manager.announce_calibration_cancelled(session, "kiosk_offline", notify_kiosk=False)
        await websocket.send_json(
            _command_error("대기실 태블릿이 오프라인입니다.", "kiosk_offline", request_id, zone_id)
        )
        return
    if ws_manager.get_calibration(zone_id, session.session_id) is not session:
        # A concurrent CALIBRATION_START (or abort) replaced this session while we awaited.
        await websocket.send_json(
            _command_error("다른 공간 보정 요청이 이 세션을 대체했습니다.", "superseded", request_id, zone_id)
        )
        return
    await websocket.send_json(
        {
            "type": "CALIBRATION_STARTED",
            "request_id": request_id,
            "zone_id": zone_id,
            "session_id": session.session_id,
            "mode": mode,
        }
    )


async def _handle_calibration_leakage_ready(websocket: WebSocket, clinic_id: str, msg: dict) -> None:
    request_id = _request_id(msg)
    session = await _remote_calibration_session(websocket, clinic_id, msg, request_id)
    if session is None:
        return
    if session.mode != "dual":
        await websocket.send_json(
            _command_error(
                "듀얼 기기 세션이 아닙니다.", "invalid_mode", request_id, session.zone_id, session.session_id
            )
        )
        return
    if session.stage != "awaiting_room_placement":
        await websocket.send_json(
            _command_error(
                "태블릿이 아직 방 안 배치 확인 단계가 아닙니다.",
                "invalid_stage",
                request_id,
                session.zone_id,
                session.session_id,
            )
        )
        return
    # The phone that confirmed placement (inside the counseling room) is the one that plays the
    # probe — the admin may have switched phones; both belong to the same clinic.
    session.remote_ws = websocket
    # Claim the stage before awaiting so a duplicate LEAKAGE_READY is rejected; new round → new probe.
    session.stage = "measuring_leakage"
    session.probe_sent = False
    live = ws_manager.kiosk_live(session.device_id)
    delivered = False
    if live is not None and live.zone_id == session.zone_id:
        ws_manager.touch_calibration(session.zone_id, session.session_id)
        delivered = await ws_manager.send_to_kiosk(
            session.device_id,
            {"type": "CALIBRATION_START_LEAKAGE", "zone_id": session.zone_id, "session_id": session.session_id},
        )
    if not delivered:
        if ws_manager.cancel_calibration(session.zone_id, session.session_id) is not None:
            await ws_manager.announce_calibration_cancelled(session, "kiosk_offline", notify_kiosk=False)
        await websocket.send_json(
            _command_error(
                "대기실 태블릿이 오프라인입니다.", "kiosk_offline", request_id, session.zone_id, session.session_id
            )
        )


async def _handle_calibration_preview(websocket: WebSocket, clinic_id: str, msg: dict) -> None:
    request_id = _request_id(msg)
    session = await _remote_calibration_session(websocket, clinic_id, msg, request_id)
    if session is None:
        return
    profile = msg.get("profile")
    if profile is None or profile in ("off", "bypass"):
        validated = profile
    elif isinstance(profile, dict):
        try:
            validated = RoomCalibrationProfileDto.model_validate(profile).model_dump(mode="json")
        except ValidationError as exc:
            await websocket.send_json(
                _command_error(
                    _validation_detail(exc), "validation_error", request_id, session.zone_id, session.session_id
                )
            )
            return
    else:
        await websocket.send_json(
            _command_error(
                "profile 형식이 올바르지 않습니다.", "validation_error", request_id, session.zone_id, session.session_id
            )
        )
        return
    ws_manager.touch_calibration(session.zone_id, session.session_id)
    delivered = await ws_manager.send_to_kiosk(
        session.device_id,
        {
            "type": "CALIBRATION_PREVIEW",
            "zone_id": session.zone_id,
            "session_id": session.session_id,
            "profile": validated,
        },
    )
    if not delivered:
        if ws_manager.cancel_calibration(session.zone_id, session.session_id) is not None:
            await ws_manager.announce_calibration_cancelled(session, "kiosk_offline", notify_kiosk=False)
        await websocket.send_json(
            _command_error(
                "대기실 태블릿이 오프라인입니다.", "kiosk_offline", request_id, session.zone_id, session.session_id
            )
        )


async def _handle_calibration_abort(websocket: WebSocket, clinic_id: str, msg: dict) -> None:
    request_id = _request_id(msg)
    session = await _remote_calibration_session(websocket, clinic_id, msg, request_id, require_session_id=False)
    if session is None:
        return
    await ws_manager.abort_zone_calibration(session.zone_id, reason="remote_abort")


_CALIBRATION_REMOTE_HANDLERS = {
    "CALIBRATION_START": _handle_calibration_start,
    "CALIBRATION_LEAKAGE_READY": _handle_calibration_leakage_ready,
    "CALIBRATION_PREVIEW": _handle_calibration_preview,
    "CALIBRATION_ABORT": _handle_calibration_abort,
}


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
                if msg == "message_too_large":
                    await websocket.send_json(_command_error("메시지가 너무 큽니다.", "message_too_large"))
                else:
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
            elif msg_type in _CALIBRATION_REMOTE_HANDLERS:
                await _CALIBRATION_REMOTE_HANDLERS[msg_type](websocket, clinic_id, msg)
            # Unknown message types are ignored for forward compatibility.
    except (WebSocketDisconnect, RuntimeError):
        pass
    except Exception:  # pragma: no cover - defensive
        logger.exception("Remote socket error")
    finally:
        ws_manager.disconnect_remote(clinic_id, websocket)
        with anyio.CancelScope(shield=True):
            # Only sessions *this* phone started: the kiosk must release its mic immediately.
            for session in ws_manager.cancel_calibrations_for_remote(websocket):
                await ws_manager.announce_calibration_cancelled(session, "remote_disconnected")
