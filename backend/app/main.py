from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Query, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from sqlalchemy import select
from sqlalchemy.orm import selectinload

from app.api.v1.routes import router as v1_router
from app.api.v1.routes import serialize_clinic, serialize_schedule, serialize_zone
from app.core.config import settings
from app.core.database import AsyncSessionLocal, init_db
from app.core.security import decode_access_token, hash_device_token
from app.models.entities import Clinic, KioskDevice, Zone, utcnow
from app.services.plans import get_plan_config
from app.ws.manager import ws_manager


@asynccontextmanager
async def lifespan(_: FastAPI):
    Path(settings.upload_dir).mkdir(parents=True, exist_ok=True)
    await init_db()
    yield


app = FastAPI(title=settings.app_name, version="0.1.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origin_list,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

Path(settings.upload_dir).mkdir(parents=True, exist_ok=True)
app.mount("/uploads", StaticFiles(directory=settings.upload_dir), name="uploads")
app.include_router(v1_router)


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok", "service": "cloudmask-api"}


@app.websocket("/ws/kiosk")
async def kiosk_ws(websocket: WebSocket, token: str = Query(...)) -> None:
    token_hash = hash_device_token(token)
    async with AsyncSessionLocal() as db:
        res = await db.execute(select(KioskDevice).where(KioskDevice.device_token_hash == token_hash))
        device = res.scalar_one_or_none()
        if not device or device.status == "revoked":
            await websocket.close(code=4401)
            return
        device_id = device.id
        paired_zone_id = device.zone_id if device.status == "paired" else None

    await ws_manager.connect_kiosk(device_id, websocket)

    # Notify clinic remotes if already paired
    clinic_id_for_status: str | None = None
    if paired_zone_id:
        async with AsyncSessionLocal() as db:
            z_res = await db.execute(
                select(Zone)
                .options(selectinload(Zone.kiosk_device), selectinload(Zone.schedules))
                .where(Zone.id == paired_zone_id)
            )
            zone = z_res.scalar_one_or_none()
            if zone:
                clinic_id_for_status = zone.clinic_id
                c_res = await db.execute(select(Clinic).where(Clinic.id == zone.clinic_id))
                clinic = c_res.scalar_one()
                await ws_manager.send_to_kiosk(
                    device_id,
                    {
                        "type": "STATE_SYNC",
                        "zone": serialize_zone(zone).model_dump(),
                        "clinic": serialize_clinic(clinic).model_dump(),
                        "schedules": [serialize_schedule(s).model_dump() for s in zone.schedules],
                    },
                )
                await ws_manager.broadcast_to_remotes(
                    zone.clinic_id,
                    {
                        "type": "DEVICE_STATUS",
                        "zone_id": zone.id,
                        "paired": True,
                        "online": True,
                        "is_playing": zone.is_playing,
                    },
                )

    try:
        while True:
            msg = await websocket.receive_json()
            if msg.get("type") == "HEARTBEAT":
                async with AsyncSessionLocal() as db:
                    res = await db.execute(select(KioskDevice).where(KioskDevice.id == device_id))
                    dev = res.scalar_one_or_none()
                    if dev:
                        dev.last_seen_at = utcnow()
                        await db.commit()
                        if dev.status == "paired" and dev.zone_id:
                            z_res = await db.execute(select(Zone).where(Zone.id == dev.zone_id))
                            z = z_res.scalar_one_or_none()
                            if z:
                                clinic_id_for_status = z.clinic_id
                                paired_zone_id = z.id
                                await ws_manager.broadcast_to_remotes(
                                    z.clinic_id,
                                    {
                                        "type": "DEVICE_STATUS",
                                        "zone_id": z.id,
                                        "paired": True,
                                        "online": True,
                                        "is_playing": bool(msg.get("is_playing", z.is_playing)),
                                    },
                                )
    except WebSocketDisconnect:
        pass
    finally:
        ws_manager.disconnect_kiosk(device_id, websocket)
        if clinic_id_for_status and paired_zone_id:
            await ws_manager.broadcast_to_remotes(
                clinic_id_for_status,
                {
                    "type": "DEVICE_STATUS",
                    "zone_id": paired_zone_id,
                    "paired": True,
                    "online": False,
                    "is_playing": False,
                },
            )


@app.websocket("/ws/remote")
async def remote_ws(websocket: WebSocket, token: str = Query(...)) -> None:
    payload = decode_access_token(token)
    if not payload or not payload.get("clinic_id"):
        await websocket.close(code=4401)
        return
    clinic_id = str(payload["clinic_id"])
    await ws_manager.connect_remote(clinic_id, websocket)

    try:
        while True:
            msg = await websocket.receive_json()
            if msg.get("type") == "COMMAND_UPDATE_ZONE":
                zone_id = msg.get("zone_id")
                patch = msg.get("patch") or {}
                if not zone_id or not isinstance(patch, dict):
                    continue
                async with AsyncSessionLocal() as db:
                    c_res = await db.execute(
                        select(Clinic)
                        .options(selectinload(Clinic.subscription))
                        .where(Clinic.id == clinic_id)
                    )
                    clinic = c_res.scalar_one_or_none()
                    z_res = await db.execute(
                        select(Zone)
                        .options(selectinload(Zone.kiosk_device), selectinload(Zone.schedules))
                        .where(Zone.id == zone_id, Zone.clinic_id == clinic_id)
                    )
                    zone = z_res.scalar_one_or_none()
                    if not clinic or not zone:
                        continue

                    plan_tier = clinic.subscription.plan_tier if clinic.subscription else "solo"
                    allowed_fields = {
                        "space_mode",
                        "masking_level",
                        "piano_density",
                        "master_volume",
                        "theme_override",
                        "fft_enabled",
                        "is_playing",
                    }
                    for key, val in patch.items():
                        if key not in allowed_fields:
                            continue
                        if key == "fft_enabled" and val is True and not get_plan_config(plan_tier).local_fft:
                            continue
                        setattr(zone, key, val)

                    await db.commit()
                    await db.refresh(zone)
                    device_id = (
                        zone.kiosk_device.id
                        if (zone.kiosk_device and zone.kiosk_device.status == "paired")
                        else None
                    )
                    await ws_manager.broadcast_zone_state(
                        clinic_id=clinic.id,
                        device_id=device_id,
                        zone_payload=serialize_zone(zone).model_dump(),
                        clinic_payload=serialize_clinic(clinic).model_dump(),
                        schedules_payload=[serialize_schedule(s).model_dump() for s in zone.schedules],
                    )
    except WebSocketDisconnect:
        pass
    finally:
        ws_manager.disconnect_remote(clinic_id, websocket)
