import copy
import json
import logging
import secrets
from datetime import timedelta
from pathlib import Path

from fastapi import APIRouter, Depends, File, Header, HTTPException, Request, Response, UploadFile, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.api.deps import (
    get_current_clinic,
    get_current_kiosk_device,
    get_current_user,
    load_owned_clinic,
    require_subscription,
)
from app.api.serializers import (  # re-exported for backwards compatibility
    DEFAULT_NOTICE,
    broadcast_clinic_zones,
    broadcast_zone,
    calibration_measurement_hash,
    canonical_profile_json,
    load_clinic_zones,
    paired_device_id,
    serialize_clinic,
    serialize_schedule,
    serialize_zone,
    visible_schedules,
    zone_sync_payload,
)
from app.core.config import settings
from app.core.database import get_db
from app.core.ratelimit import enforce_rate_limit, rate_limit, rate_limiter
from app.core.security import (
    create_access_token,
    create_refresh_token,
    decode_refresh_token,
    decrypt_secret,
    encrypt_secret,
    generate_device_token,
    generate_pairing_code,
    hash_device_token,
    hash_password_async,
    verify_password_async,
)
from app.models.entities import Clinic, KioskDevice, PaymentLog, Schedule, Subscription, User, Zone, utcnow
from app.schemas.dto import (
    AuthResponse,
    BulkPlaybackRequest,
    CalibrationToggleRequest,
    ClinicOut,
    ClinicUpdate,
    KioskBootstrapResponse,
    KioskPairRequest,
    KioskRegisterRequest,
    KioskRegisterResponse,
    LoginRequest,
    PaymentLogOut,
    PlanChangeRequest,
    RoomCalibrationSaveRequest,
    ScheduleCreate,
    ScheduleOut,
    ScheduleUpdate,
    SignupRequest,
    SubscriptionOut,
    TossIssueKeyRequest,
    WsTicketResponse,
    ZoneCreate,
    ZoneOut,
    ZoneUpdate,
)
from app.services import toss
from app.services.billing import (
    charge_and_start_period,
    count_zones,
    customer_key_for,
    enforce_entitlements,
    subscription_out,
)
from app.services.plans import PAID_TIERS, as_utc, effective_tier, get_plan_config
from app.ws.manager import WS_TICKET_TTL_SECONDS, ws_manager

__all__ = [
    "router",
    "serialize_clinic",
    "serialize_schedule",
    "serialize_zone",
    "zone_sync_payload",
    "visible_schedules",
]

logger = logging.getLogger("cloudmask.api")

router = APIRouter(prefix="/api/v1")

PAIRING_CODE_TTL = timedelta(minutes=10)
TIER_RANK = {"solo": 1, "clinic": 2}


# Backwards-compatible alias (previously defined here)
_as_utc = as_utc


def _tier(clinic: Clinic) -> str:
    return effective_tier(clinic.subscription)


async def _load_zone_full(db: AsyncSession, zone_id: str, clinic_id: str | None = None) -> Zone | None:
    stmt = (
        select(Zone)
        .options(selectinload(Zone.kiosk_device), selectinload(Zone.schedules))
        .where(Zone.id == zone_id)
        .execution_options(populate_existing=True)
    )
    if clinic_id:
        stmt = stmt.where(Zone.clinic_id == clinic_id)
    result = await db.execute(stmt)
    return result.scalar_one_or_none()


async def _require_zone(db: AsyncSession, zone_id: str, clinic_id: str, detail: str = "존을 찾을 수 없습니다.") -> Zone:
    zone = await _load_zone_full(db, zone_id, clinic_id)
    if zone is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=detail)
    return zone


async def _create_clinic_account(
    db: AsyncSession,
    email: str,
    password_hash: str,
    name: str,
    clinic_name: str,
    category: str = "counseling",
    locale: str = "ko",
) -> tuple[User, Clinic, Subscription, Zone]:
    """Stage a new owner + clinic + trial subscription + default zone. Caller commits."""
    user = User(
        email=email.lower().strip(),
        password_hash=password_hash,
        name=name.strip(),
        locale=locale,
    )
    db.add(user)
    await db.flush()

    clinic = Clinic(
        owner_id=user.id,
        name=clinic_name.strip(),
        category=category,
        custom_notice=DEFAULT_NOTICE,
        default_theme="auto",
    )
    db.add(clinic)
    await db.flush()

    trial_cfg = get_plan_config("trial")
    sub = Subscription(
        clinic_id=clinic.id,
        plan_tier="trial",
        billing_cycle="monthly",
        status="trialing",
        max_zones=trial_cfg.max_zones,
        trial_ends_at=utcnow() + timedelta(days=settings.trial_days),
        cancel_at_period_end=False,
        toss_customer_key=f"cust_{clinic.id[:12]}",
    )
    db.add(sub)

    default_zone = Zone(
        clinic_id=clinic.id,
        name="1층 대기실",
        space_mode="cloud",
        masking_level=65,
        piano_density=55,
        master_volume=65,
        theme_override="auto",
        fft_enabled=False,
        is_playing=True,
    )
    db.add(default_zone)
    await db.flush()

    db.add(
        Schedule(
            zone_id=default_zone.id,
            days_of_week=[1, 2, 3, 4, 5],
            start_time="09:00",
            space_mode="cloud",
            masking_level=65,
            piano_density=55,
            is_playing=True,
            is_active=True,
        )
    )
    await db.flush()
    return user, clinic, sub, default_zone


# ── Auth ──────────────────────────────────────────────────────────────────────


def _set_refresh_cookie(response: Response, user_id: str, clinic_id: str) -> None:
    response.set_cookie(
        key=settings.refresh_cookie_name,
        value=create_refresh_token(user_id, clinic_id),
        max_age=settings.refresh_token_expire_days * 24 * 3600,
        httponly=True,
        secure=settings.cookie_secure,
        samesite=settings.cookie_samesite,
        path=settings.refresh_cookie_path,
    )


def _clear_refresh_cookie(response: Response) -> None:
    response.delete_cookie(
        key=settings.refresh_cookie_name,
        path=settings.refresh_cookie_path,
        httponly=True,
        secure=settings.cookie_secure,
        samesite=settings.cookie_samesite,
    )


def _issue_session(response: Response, user: User, clinic: Clinic) -> AuthResponse:
    _set_refresh_cookie(response, user.id, clinic.id)
    sub = clinic.subscription
    return AuthResponse(
        access_token=create_access_token(user.id, clinic.id),
        user_id=user.id,
        email=user.email,
        name=user.name,
        clinic_id=clinic.id,
        clinic_name=clinic.name,
        plan_tier=sub.plan_tier if sub else "expired",
    )


@router.post("/auth/signup", response_model=AuthResponse, status_code=status.HTTP_201_CREATED)
async def signup(payload: SignupRequest, response: Response, db: AsyncSession = Depends(get_db)) -> AuthResponse:
    email = payload.email.lower().strip()
    existing = await db.execute(select(User.id).where(User.email == email))
    if existing.scalar_one_or_none():
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="이미 가입된 이메일입니다.")

    password_hash = await hash_password_async(payload.password)
    try:
        user, clinic, _sub, _zone = await _create_clinic_account(
            db=db,
            email=email,
            password_hash=password_hash,
            name=payload.name,
            clinic_name=payload.clinic_name,
            category=payload.category,
            locale=payload.locale,
        )
        await db.commit()
    except IntegrityError:
        # Lost a race against a concurrent signup with the same email.
        await db.rollback()
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="이미 가입된 이메일입니다.")

    clinic = await load_owned_clinic(db, user.id)
    if clinic is None:  # pragma: no cover - just created
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="계정 생성에 실패했습니다.")
    return _issue_session(response, user, clinic)


@router.post(
    "/auth/login",
    response_model=AuthResponse,
    dependencies=[Depends(rate_limit("login", "rate_limit_login"))],
)
async def login(payload: LoginRequest, response: Response, db: AsyncSession = Depends(get_db)) -> AuthResponse:
    email = payload.email.lower().strip()
    # The per-IP bucket (dependency above) misses brute force through a shared proxy IP or from
    # rotating IPs, so every attempt also counts against a per-account bucket.
    enforce_rate_limit(f"login_email:{email}", "rate_limit_login_email")
    result = await db.execute(select(User).where(User.email == email))
    user = result.scalar_one_or_none()
    valid = await verify_password_async(payload.password, user.password_hash if user else None)
    if not user or not valid:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="이메일 또는 비밀번호가 올바르지 않습니다.")

    clinic = await load_owned_clinic(db, user.id)
    if clinic is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="등록된 공간 정보가 없습니다.")
    return _issue_session(response, user, clinic)


DEMO_EMAIL = "demo@maumgyeol.kr"


@router.post("/auth/demo", response_model=AuthResponse)
async def demo_login(response: Response, db: AsyncSession = Depends(get_db)) -> AuthResponse:
    """One-click demo account for rapid evaluation of remote control and kiosk pairing."""
    if not settings.allow_demo_login:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="데모 로그인이 비활성화되어 있습니다.")

    result = await db.execute(select(User).where(User.email == DEMO_EMAIL))
    user = result.scalar_one_or_none()
    if not user:
        # Random, never-disclosed password: the demo account is reachable only via this endpoint.
        password_hash = await hash_password_async(secrets.token_urlsafe(24))
        try:
            user, clinic, _sub, _zone = await _create_clinic_account(
                db=db,
                email=DEMO_EMAIL,
                password_hash=password_hash,
                name="김서연 원장",
                clinic_name="마음결 심리상담센터",
                category="counseling",
            )
            db.add(
                Zone(
                    clinic_id=clinic.id,
                    name="1번 상담실 문 앞",
                    space_mode="canyon",
                    masking_level=78,
                    piano_density=45,
                    master_volume=70,
                    theme_override="auto",
                    fft_enabled=False,
                    is_playing=True,
                )
            )
            await db.commit()
        except IntegrityError:
            # Another request created the demo account concurrently.
            await db.rollback()
            result = await db.execute(select(User).where(User.email == DEMO_EMAIL))
            user = result.scalar_one_or_none()
            if not user:
                raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="잠시 후 다시 시도해 주세요.")

    clinic = await load_owned_clinic(db, user.id)
    if clinic is None:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="데모 공간을 준비하지 못했습니다.")
    return _issue_session(response, user, clinic)


def _refresh_rejected(detail: str) -> JSONResponse:
    res = JSONResponse(status_code=status.HTTP_401_UNAUTHORIZED, content={"detail": detail})
    _clear_refresh_cookie(res)
    return res


@router.post("/auth/refresh", response_model=AuthResponse)
async def refresh_session(request: Request, response: Response, db: AsyncSession = Depends(get_db)):
    token = request.cookies.get(settings.refresh_cookie_name)
    if not token:
        return _refresh_rejected("세션이 만료되었습니다. 다시 로그인해 주세요.")
    payload = decode_refresh_token(token)
    if not payload or not payload.get("sub"):
        return _refresh_rejected("유효하지 않은 세션입니다. 다시 로그인해 주세요.")

    result = await db.execute(select(User).where(User.id == payload["sub"]))
    user = result.scalar_one_or_none()
    if not user:
        return _refresh_rejected("사용자를 찾을 수 없습니다.")
    clinic = await load_owned_clinic(db, user.id)
    if clinic is None:
        return _refresh_rejected("등록된 공간 정보가 없습니다.")
    return _issue_session(response, user, clinic)


@router.post("/auth/logout", status_code=status.HTTP_204_NO_CONTENT)
async def logout() -> Response:
    res = Response(status_code=status.HTTP_204_NO_CONTENT)
    _clear_refresh_cookie(res)
    return res


@router.get("/auth/me")
async def auth_me(
    user: User = Depends(get_current_user),
    clinic: Clinic = Depends(get_current_clinic),
) -> dict:
    return {
        "user": {"id": user.id, "email": user.email, "name": user.name, "locale": user.locale},
        "clinic": serialize_clinic(clinic).model_dump(),
        "plan_tier": clinic.subscription.plan_tier if clinic.subscription else "expired",
        "effective_tier": _tier(clinic),
    }


WS_TICKET_RATE_LIMIT = 30
WS_TICKET_RATE_WINDOW_SECONDS = 60


def _enforce_fixed_rate_limit(key: str, limit: int, window_seconds: float) -> None:
    """Like `enforce_rate_limit`, but with a fixed (non-settings) limit/window."""
    if not settings.rate_limit_enabled:
        return
    allowed, retry_after = rate_limiter.hit(key, limit, window_seconds)
    if not allowed:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.",
            headers={"Retry-After": str(int(retry_after) + 1)},
        )


@router.post("/auth/ws-ticket", response_model=WsTicketResponse)
async def issue_ws_ticket(
    user: User = Depends(get_current_user),
    clinic: Clinic = Depends(get_current_clinic),
) -> WsTicketResponse:
    """30 s single-use ticket for `/ws/remote?ticket=…` so the long-lived JWT never sits in a URL."""
    # P-H5: per-user cap so one account cannot flood the bounded global ticket store
    # and evict other clinics' pending tickets.
    _enforce_fixed_rate_limit(f"ws_ticket:{user.id}", WS_TICKET_RATE_LIMIT, WS_TICKET_RATE_WINDOW_SECONDS)
    ticket = ws_manager.issue_ws_ticket(user.id, clinic.id)
    return WsTicketResponse(ticket=ticket, expires_in=int(WS_TICKET_TTL_SECONDS))


# ── Clinic & Branding ─────────────────────────────────────────────────────────


@router.get("/clinics/me", response_model=ClinicOut)
async def get_clinic(clinic: Clinic = Depends(get_current_clinic)) -> ClinicOut:
    return serialize_clinic(clinic)


@router.patch("/clinics/me", response_model=ClinicOut)
async def update_clinic(
    payload: ClinicUpdate,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> ClinicOut:
    tier = _tier(clinic)

    # custom_notice: omitted/null → untouched; "" (or whitespace) → cleared back to the default.
    notice_given = payload.custom_notice is not None
    new_notice = ((payload.custom_notice or "").strip() or None) if notice_given else clinic.custom_notice
    notice_changes_to_custom = (
        notice_given and new_notice is not None and new_notice not in (clinic.custom_notice, DEFAULT_NOTICE)
    )
    # Only *setting a new custom text* is a premium feature; saving the name/theme with the
    # notice omitted or unchanged, or clearing it, works on every tier.
    if notice_changes_to_custom and not get_plan_config(tier).custom_branding:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="안심 디스플레이 문구 커스텀은 Clinic 플랜에서 지원됩니다.",
        )
    if payload.name is not None:
        clinic.name = payload.name.strip()
    if payload.category is not None:
        clinic.category = payload.category
    if payload.default_theme is not None:
        clinic.default_theme = payload.default_theme
    if notice_given:
        clinic.custom_notice = new_notice

    await db.commit()
    await broadcast_clinic_zones(db, clinic, tier)
    return serialize_clinic(clinic)


PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
JPEG_MAGIC = b"\xff\xd8\xff"


def _detect_image_ext(data: bytes) -> str | None:
    if data.startswith(PNG_MAGIC):
        return ".png"
    if data.startswith(JPEG_MAGIC):
        return ".jpg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    return None


def _uploads_root() -> Path:
    return Path(settings.upload_dir).resolve()


def _delete_logo_file(logo_url: str | None) -> None:
    """Remove a previously uploaded logo, refusing anything outside the uploads directory."""
    if not logo_url or not logo_url.startswith("/uploads/"):
        return
    name = logo_url[len("/uploads/"):]
    if not name or "/" in name or "\\" in name or name.startswith("."):
        return
    root = _uploads_root()
    path = (root / name).resolve()
    if path.parent != root:
        return
    try:
        path.unlink(missing_ok=True)
    except OSError:
        logger.warning("Failed to delete old logo %s", path)


async def _read_upload_capped(file: UploadFile, limit: int) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await file.read(64 * 1024)
        if not chunk:
            break
        total += len(chunk)
        if total > limit:
            raise HTTPException(
                status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                detail="로고 파일은 2MB 이하만 지원합니다.",
            )
        chunks.append(chunk)
    return b"".join(chunks)


@router.post("/clinics/me/logo", response_model=ClinicOut)
async def upload_clinic_logo(
    file: UploadFile = File(...),
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> ClinicOut:
    tier = _tier(clinic)
    if not get_plan_config(tier).custom_branding:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="병원 로고 커스텀은 Clinic 플랜에서 지원됩니다.",
        )

    filename = (file.filename or "").lower()
    content_type = (file.content_type or "").lower()
    if filename.endswith((".svg", ".svgz")) or "svg" in content_type:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="보안상 SVG 로고는 지원하지 않습니다. PNG, JPG, WEBP 이미지를 업로드해 주세요.",
        )

    content = await _read_upload_capped(file, settings.max_logo_bytes)
    ext = _detect_image_ext(content)
    if ext is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="PNG, JPG, WEBP 이미지만 업로드 가능합니다.",
        )

    upload_dir = _uploads_root()
    upload_dir.mkdir(parents=True, exist_ok=True)
    new_name = f"clinic_{clinic.id}_{secrets.token_hex(8)}{ext}"
    (upload_dir / new_name).write_bytes(content)

    previous = clinic.logo_url
    clinic.logo_url = f"/uploads/{new_name}"
    try:
        await db.commit()
    except Exception:
        (upload_dir / new_name).unlink(missing_ok=True)
        raise
    if previous != clinic.logo_url:
        _delete_logo_file(previous)

    await broadcast_clinic_zones(db, clinic, tier)
    return serialize_clinic(clinic)


@router.delete("/clinics/me/logo", response_model=ClinicOut)
async def delete_clinic_logo(
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> ClinicOut:
    previous = clinic.logo_url
    clinic.logo_url = None
    await db.commit()
    _delete_logo_file(previous)
    await broadcast_clinic_zones(db, clinic, _tier(clinic))
    return serialize_clinic(clinic)


# ── Zones ─────────────────────────────────────────────────────────────────────


@router.get("/zones", response_model=list[ZoneOut])
async def list_zones(
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> list[ZoneOut]:
    tier = _tier(clinic)
    return [serialize_zone(z, tier) for z in await load_clinic_zones(db, clinic.id)]


@router.post("/zones", response_model=ZoneOut, status_code=status.HTTP_201_CREATED)
async def create_zone(
    payload: ZoneCreate,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> ZoneOut:
    tier = _tier(clinic)
    max_zones = get_plan_config(tier).max_zones
    current_count = await count_zones(db, clinic.id)
    if current_count >= max_zones:
        detail = (
            "구독이 만료되어 공간을 추가할 수 없습니다. 플랜을 갱신해 주세요."
            if tier == "expired"
            else f"현재 플랜은 최대 {max_zones}개 공간까지 지원합니다. Clinic 플랜으로 업그레이드해 주세요."
        )
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=detail)

    zone = Zone(
        clinic_id=clinic.id,
        name=payload.name.strip(),
        space_mode=payload.space_mode,
        masking_level=70 if payload.space_mode in ("canyon", "deep_sea") else 60,
        piano_density=55,
        master_volume=65,
        theme_override=clinic.default_theme,
        fft_enabled=False,
        is_playing=True,
    )
    db.add(zone)
    await db.commit()

    full_zone = await _require_zone(db, zone.id, clinic.id)
    return serialize_zone(full_zone, tier)


@router.post("/zones/bulk/playback", response_model=list[ZoneOut])
async def bulk_playback(
    payload: BulkPlaybackRequest,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> list[ZoneOut]:
    tier = _tier(clinic)
    zones = await load_clinic_zones(db, clinic.id)
    for zone in zones:
        zone.is_playing = payload.is_playing
    await db.commit()

    zones = await load_clinic_zones(db, clinic.id)
    for zone in zones:
        await broadcast_zone(clinic, zone, tier)
    return [serialize_zone(z, tier) for z in zones]


@router.patch("/zones/{zone_id}", response_model=ZoneOut)
async def update_zone(
    zone_id: str,
    payload: ZoneUpdate,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> ZoneOut:
    zone = await _require_zone(db, zone_id, clinic.id)

    tier = _tier(clinic)
    if payload.fft_enabled is True and not get_plan_config(tier).local_fft:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="선택적 로컬 FFT 감응 모드는 Clinic 플랜에서 지원됩니다.",
        )

    for field, value in payload.changes().items():
        setattr(zone, field, value)
    await db.commit()

    zone = await _require_zone(db, zone_id, clinic.id)
    await broadcast_zone(clinic, zone, tier)
    return serialize_zone(zone, tier)


# ── Room Calibration AI ───────────────────────────────────────────────────────


def _require_calibration_basic(tier: str) -> None:
    if not get_plan_config(tier).room_calibration_basic:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="공간 맞춤 보정은 유료 플랜(Solo/Clinic)에서 지원됩니다.",
        )


CALIBRATION_BODY_MAX_BYTES = 65536


def _body_too_large() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_413_CONTENT_TOO_LARGE,
        detail=f"요청 본문은 {CALIBRATION_BODY_MAX_BYTES}바이트 이하여야 합니다.",
    )


async def calibration_save_body(request: Request) -> RoomCalibrationSaveRequest:
    """Read the raw body with a hard byte cap *before* any JSON/Pydantic parsing.

    The route declares no body parameter, so FastAPI never buffers/parses it on its own; this
    dependency streams it (rejecting by Content-Length up front, and by actual bytes for chunked
    uploads) and only then validates.
    """
    declared = request.headers.get("content-length")
    if declared is not None:
        try:
            if int(declared) > CALIBRATION_BODY_MAX_BYTES:
                raise _body_too_large()
        except ValueError:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="잘못된 Content-Length입니다.")
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > CALIBRATION_BODY_MAX_BYTES:
            raise _body_too_large()
    try:
        data = json.loads(bytes(body))
    except (ValueError, RecursionError) as exc:
        raise RequestValidationError(
            [{"type": "json_invalid", "loc": ("body",), "msg": "JSON decode error", "input": None}]
        ) from exc
    try:
        return RoomCalibrationSaveRequest.model_validate(data)
    except ValidationError as exc:
        raise RequestValidationError(
            [{**err, "loc": ("body", *err.get("loc", ()))} for err in exc.errors(include_url=False)]
        ) from exc


_CALIBRATION_SAVE_OPENAPI = {
    "requestBody": {
        "required": True,
        "description": f"RoomCalibrationSaveRequest (≤ {CALIBRATION_BODY_MAX_BYTES} bytes)",
        "content": {"application/json": {"schema": {"type": "object"}}},
    }
}


@router.put("/zones/{zone_id}/calibration", response_model=ZoneOut, openapi_extra=_CALIBRATION_SAVE_OPENAPI)
async def save_zone_calibration(
    zone_id: str,
    clinic: Clinic = Depends(get_current_clinic),
    payload: RoomCalibrationSaveRequest = Depends(calibration_save_body),
    db: AsyncSession = Depends(get_db),
) -> ZoneOut:
    zone = await _require_zone(db, zone_id, clinic.id)
    tier = _tier(clinic)
    _require_calibration_basic(tier)
    if payload.profile.mode == "dual" and not get_plan_config(tier).room_calibration_dual:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="듀얼 기기 벽 투과 실측(Mode B)은 Clinic 플랜에서 지원됩니다.",
        )

    # The committing session must be the one the server measured: no Mode A draft saved as a
    # Mode B report (or vice versa), and no commit before a validated CALIBRATION_RESULT or with
    # tampered immutable measurement diagnostics.
    await ws_manager.sweep_expired_calibrations()
    active = ws_manager.get_calibration(zone.id)
    committing = (
        active is not None
        and payload.session_id is not None
        and secrets.compare_digest(payload.session_id.encode("utf-8"), active.session_id.encode("utf-8"))
    )
    new_profile = payload.profile.model_dump(mode="json")
    if committing:
        if active.phase != "tuning" or active.draft_hash is None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="측정이 아직 완료되지 않은 공간 보정 세션입니다.",
            )
        if active.mode != payload.profile.mode:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="세션의 측정 모드와 프로필 모드가 일치하지 않습니다.",
            )
        if active.measurement_hash is not None and not secrets.compare_digest(
            calibration_measurement_hash(new_profile), active.measurement_hash
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="측정된 공간 진단 값이 검증된 세션 초안과 일치하지 않습니다.",
            )
    if zone.calibration_profile is None or canonical_profile_json(zone.calibration_profile) != canonical_profile_json(
        new_profile
    ):
        # Only a real change rotates the backup: a double-tap / retry of the same save must not
        # overwrite the last good backup with an identical copy.
        if zone.calibration_profile is not None:
            zone.calibration_backup = copy.deepcopy(zone.calibration_profile)
        zone.calibration_profile = new_profile
    zone.calibration_enabled = True
    if payload.apply_recommended:
        rec = payload.profile.recommended
        zone.space_mode = rec.space_mode
        zone.masking_level = rec.masking_level
        zone.piano_density = rec.piano_density
        zone.master_volume = rec.master_volume
    await db.commit()

    active = ws_manager.get_calibration(zone.id)
    if active is not None:
        if payload.session_id and secrets.compare_digest(
            payload.session_id.encode("utf-8"), active.session_id.encode("utf-8")
        ):
            # Same flow completing: end quietly; STATE_SYNC below delivers the committed profile.
            ws_manager.cancel_calibration(zone.id, active.session_id)
        else:
            # A different in-flight measurement (e.g. another phone): stop the kiosk cleanly.
            await ws_manager.abort_zone_calibration(zone.id, reason="applied")

    zone = await _require_zone(db, zone_id, clinic.id)
    await broadcast_zone(clinic, zone, tier)
    return serialize_zone(zone, tier)


@router.patch("/zones/{zone_id}/calibration/toggle", response_model=ZoneOut)
async def toggle_zone_calibration(
    zone_id: str,
    payload: CalibrationToggleRequest,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> ZoneOut:
    zone = await _require_zone(db, zone_id, clinic.id)
    tier = _tier(clinic)
    if payload.enabled is True and zone.calibration_profile is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="저장된 공간 맞춤 보정 프로필이 없습니다.",
        )
    zone.calibration_enabled = payload.enabled
    await db.commit()

    zone = await _require_zone(db, zone_id, clinic.id)
    await broadcast_zone(clinic, zone, tier)
    return serialize_zone(zone, tier)


@router.post("/zones/{zone_id}/calibration/rollback", response_model=ZoneOut)
async def rollback_zone_calibration(
    zone_id: str,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> ZoneOut:
    zone = await _require_zone(db, zone_id, clinic.id)
    tier = _tier(clinic)
    _require_calibration_basic(tier)
    if zone.calibration_backup is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="복원할 이전 보정 프로필이 없습니다.",
        )
    # One-way restore: the backup is consumed, so a second call is a 409 instead of a silent redo.
    zone.calibration_profile = copy.deepcopy(zone.calibration_backup)
    zone.calibration_backup = None
    zone.calibration_enabled = True
    await db.commit()

    zone = await _require_zone(db, zone_id, clinic.id)
    await broadcast_zone(clinic, zone, tier)
    return serialize_zone(zone, tier)


@router.delete("/zones/{zone_id}/calibration", response_model=ZoneOut)
async def reset_zone_calibration(
    zone_id: str,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> ZoneOut:
    zone = await _require_zone(db, zone_id, clinic.id)
    tier = _tier(clinic)
    zone.calibration_enabled = False
    zone.calibration_profile = None
    zone.calibration_backup = None
    await db.commit()
    await ws_manager.sweep_expired_calibrations()
    await ws_manager.abort_zone_calibration(zone.id, reason="calibration_deleted")

    zone = await _require_zone(db, zone_id, clinic.id)
    await broadcast_zone(clinic, zone, tier)
    return serialize_zone(zone, tier)


@router.delete("/zones/{zone_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_zone(
    zone_id: str,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> None:
    zone = await _require_zone(db, zone_id, clinic.id)

    revoked_device_id: str | None = None
    if zone.kiosk_device:
        revoked_device_id = zone.kiosk_device.id
        zone.kiosk_device.status = "revoked"
        zone.kiosk_device.zone_id = None
        zone.kiosk_device.pairing_code = None
        zone.kiosk_device.pairing_expires_at = None

    await db.delete(zone)
    await db.commit()
    await ws_manager.abort_zone_calibration(zone_id, reason="zone_deleted")
    if revoked_device_id:
        await ws_manager.notify_unpaired(revoked_device_id, clinic.id, zone_id)


# ── Kiosk Zero-Login Pairing ──────────────────────────────────────────────────


async def _allocate_pairing_code(db: AsyncSession, device: KioskDevice | None = None) -> str:
    """Pick an unused 6-digit code. Stale codes (expired / non-unpaired holders) are reclaimed."""
    now = utcnow()
    for _ in range(25):
        code = generate_pairing_code()
        res = await db.execute(select(KioskDevice).where(KioskDevice.pairing_code == code))
        holder = res.scalar_one_or_none()
        if holder is None:
            return code
        if device is not None and holder.id == device.id:
            continue  # force a different code on refresh
        holder_exp = as_utc(holder.pairing_expires_at)
        if holder.status != "unpaired" or holder_exp is None or holder_exp < now:
            holder.pairing_code = None
            holder.pairing_expires_at = None
            await db.flush()
            return code
    raise HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="페어링 코드를 생성하지 못했습니다. 잠시 후 다시 시도해 주세요.",
    )


@router.post(
    "/kiosks/register",
    response_model=KioskRegisterResponse,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(rate_limit("kiosk_register", "rate_limit_register"))],
)
async def register_kiosk(
    payload: KioskRegisterRequest,
    db: AsyncSession = Depends(get_db),
) -> KioskRegisterResponse:
    for _attempt in range(3):
        raw_token = generate_device_token()
        code = await _allocate_pairing_code(db)
        expires_at = utcnow() + PAIRING_CODE_TTL
        device = KioskDevice(
            device_token_hash=hash_device_token(raw_token),
            pairing_code=code,
            pairing_expires_at=expires_at,
            status="unpaired",
            user_agent=payload.user_agent,
            last_seen_at=utcnow(),
        )
        db.add(device)
        try:
            await db.commit()
        except IntegrityError:
            await db.rollback()  # concurrent request grabbed the same code
            continue
        return KioskRegisterResponse(
            device_id=device.id,
            device_token=raw_token,
            pairing_code=code,
            pairing_expires_at=expires_at,
        )
    raise HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="페어링 코드를 생성하지 못했습니다. 잠시 후 다시 시도해 주세요.",
    )


@router.post(
    "/kiosks/me/refresh-code",
    response_model=KioskRegisterResponse,
    dependencies=[Depends(rate_limit("kiosk_register", "rate_limit_register"))],
)
async def refresh_pairing_code(
    device: KioskDevice = Depends(get_current_kiosk_device),
    x_device_token: str | None = Header(default=None, alias="X-Device-Token"),
    db: AsyncSession = Depends(get_db),
) -> KioskRegisterResponse:
    raw_token = x_device_token or ""  # already validated by get_current_kiosk_device
    if device.status != "unpaired":
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="이미 연결된 기기입니다.")
    device_id = device.id
    for _attempt in range(3):
        code = await _allocate_pairing_code(db, device)
        expires_at = utcnow() + PAIRING_CODE_TTL
        device.pairing_code = code
        device.pairing_expires_at = expires_at
        device.last_seen_at = utcnow()
        try:
            await db.commit()
        except IntegrityError:
            await db.rollback()
            res = await db.execute(select(KioskDevice).where(KioskDevice.id == device_id))
            device = res.scalar_one()
            continue
        return KioskRegisterResponse(
            device_id=device.id,
            device_token=raw_token,
            pairing_code=code,
            pairing_expires_at=expires_at,
        )
    raise HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="페어링 코드를 생성하지 못했습니다. 잠시 후 다시 시도해 주세요.",
    )


@router.post(
    "/kiosks/pair",
    response_model=ZoneOut,
    dependencies=[Depends(rate_limit("kiosk_pair", "rate_limit_pair"))],
)
async def pair_kiosk(
    payload: KioskPairRequest,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> ZoneOut:
    # P-H4: per-clinic bucket on top of the per-IP dependency so rotating source IPs
    # cannot brute-force the 6-digit pairing code space against one clinic.
    enforce_rate_limit(f"kiosk_pair_clinic:{clinic.id}", "rate_limit_pair")
    zone = await _require_zone(db, payload.zone_id, clinic.id, "연결할 존을 찾을 수 없습니다.")

    dev_res = await db.execute(
        select(KioskDevice).where(
            KioskDevice.pairing_code == payload.pairing_code,
            KioskDevice.status == "unpaired",
        )
    )
    device = dev_res.scalar_one_or_none()
    if not device:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="유효하지 않은 6자리 페어링 코드입니다.")

    expires_at = as_utc(device.pairing_expires_at)
    if expires_at is None or expires_at < utcnow():
        raise HTTPException(status_code=status.HTTP_410_GONE, detail="페어링 코드가 만료되었습니다. 태블릿을 새로고침해 주세요.")

    # Revoke the device previously paired to this zone, if any.
    old_device_id: str | None = None
    if zone.kiosk_device and zone.kiosk_device.id != device.id:
        old_device_id = zone.kiosk_device.id
        zone.kiosk_device.status = "revoked"
        zone.kiosk_device.zone_id = None
        await db.flush()

    device.zone_id = zone.id
    device.status = "paired"
    device.pairing_code = None
    device.pairing_expires_at = None
    device.last_seen_at = utcnow()
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="다른 요청이 먼저 처리되었습니다. 다시 시도해 주세요.")

    # Re-pairing invalidates any measurement running on the previous tablet.
    await ws_manager.abort_zone_calibration(zone.id, reason="device_repaired")
    if old_device_id:
        await ws_manager.notify_unpaired(old_device_id, clinic.id, zone.id)

    tier = _tier(clinic)
    zone = await _require_zone(db, zone.id, clinic.id)
    payload_out = zone_sync_payload(clinic, zone, tier)
    await ws_manager.notify_pairing_completed(
        device_id=device.id,
        clinic_id=clinic.id,
        zone_payload=payload_out["zone"],
        clinic_payload=payload_out["clinic"],
        schedules_payload=payload_out["schedules"],
    )
    return serialize_zone(zone, tier)


@router.post("/kiosks/{zone_id}/unpair", response_model=ZoneOut)
async def unpair_kiosk(
    zone_id: str,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> ZoneOut:
    zone = await _require_zone(db, zone_id, clinic.id)

    if zone.kiosk_device:
        old_id = zone.kiosk_device.id
        zone.kiosk_device.status = "revoked"
        zone.kiosk_device.zone_id = None
        await db.commit()
        await ws_manager.notify_unpaired(old_id, clinic.id, zone.id)

    zone = await _require_zone(db, zone_id, clinic.id)
    return serialize_zone(zone, _tier(clinic))


@router.get("/kiosks/me/bootstrap", response_model=KioskBootstrapResponse)
async def kiosk_bootstrap(
    device: KioskDevice = Depends(get_current_kiosk_device),
    db: AsyncSession = Depends(get_db),
) -> KioskBootstrapResponse:
    device.last_seen_at = utcnow()
    await db.commit()

    if device.status != "paired" or not device.zone_id:
        return KioskBootstrapResponse(
            paired=False,
            device_id=device.id,
            pairing_code=device.pairing_code,
            pairing_expires_at=device.pairing_expires_at,
        )

    zone = await _load_zone_full(db, device.zone_id)
    if not zone:
        return KioskBootstrapResponse(paired=False, device_id=device.id)

    clinic_res = await db.execute(
        select(Clinic).options(selectinload(Clinic.subscription)).where(Clinic.id == zone.clinic_id)
    )
    clinic = clinic_res.scalar_one()
    tier = _tier(clinic)
    zone_out = serialize_zone(zone, tier)
    return KioskBootstrapResponse(
        paired=True,
        device_id=device.id,
        zone=zone_out,
        clinic=serialize_clinic(clinic, tier),
        schedules=zone_out.schedules,
    )


# ── Schedules ─────────────────────────────────────────────────────────────────


def _require_schedule_feature(clinic: Clinic) -> str:
    tier = _tier(clinic)
    if not get_plan_config(tier).schedules:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="영업시간 자동 스케줄러는 Clinic 플랜에서 지원됩니다.",
        )
    return tier


async def _require_schedule(db: AsyncSession, zone: Zone, schedule_id: str) -> Schedule:
    res = await db.execute(select(Schedule).where(Schedule.id == schedule_id, Schedule.zone_id == zone.id))
    schedule = res.scalar_one_or_none()
    if not schedule:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="스케줄을 찾을 수 없습니다.")
    return schedule


@router.get("/zones/{zone_id}/schedules", response_model=list[ScheduleOut])
async def list_schedules(
    zone_id: str,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> list[ScheduleOut]:
    zone = await _require_zone(db, zone_id, clinic.id)
    return [serialize_schedule(s) for s in zone.schedules]


@router.post("/zones/{zone_id}/schedules", response_model=ScheduleOut, status_code=status.HTTP_201_CREATED)
async def create_schedule(
    zone_id: str,
    payload: ScheduleCreate,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> ScheduleOut:
    tier = _require_schedule_feature(clinic)
    zone = await _require_zone(db, zone_id, clinic.id)

    schedule = Schedule(zone_id=zone.id, **payload.model_dump())
    db.add(schedule)
    await db.commit()
    await db.refresh(schedule)

    zone = await _require_zone(db, zone_id, clinic.id)
    await broadcast_zone(clinic, zone, tier)
    return serialize_schedule(schedule)


@router.patch("/zones/{zone_id}/schedules/{schedule_id}", response_model=ScheduleOut)
async def update_schedule(
    zone_id: str,
    schedule_id: str,
    payload: ScheduleUpdate,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> ScheduleOut:
    tier = _require_schedule_feature(clinic)
    zone = await _require_zone(db, zone_id, clinic.id)
    schedule = await _require_schedule(db, zone, schedule_id)

    for field, value in payload.model_dump(exclude_unset=True).items():
        if value is None:
            continue
        setattr(schedule, field, list(value) if field == "days_of_week" else value)
    await db.commit()
    await db.refresh(schedule)

    zone = await _require_zone(db, zone_id, clinic.id)
    await broadcast_zone(clinic, zone, tier)
    return serialize_schedule(schedule)


@router.delete("/zones/{zone_id}/schedules/{schedule_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_schedule(
    zone_id: str,
    schedule_id: str,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> None:
    zone = await _require_zone(db, zone_id, clinic.id)
    schedule = await _require_schedule(db, zone, schedule_id)

    await db.delete(schedule)
    await db.commit()

    zone = await _require_zone(db, zone_id, clinic.id)
    await broadcast_zone(clinic, zone, _tier(clinic))


# ── Billing (TossPayments) ────────────────────────────────────────────────────


async def _guard_zone_count(db: AsyncSession, clinic_id: str, target_tier: str) -> None:
    """Refuse a plan whose zone limit is below the clinic's current zone count."""
    cfg = get_plan_config(target_tier)
    zone_count = await count_zones(db, clinic_id)
    if zone_count > cfg.max_zones:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=(
                f"{target_tier.capitalize()} 플랜 전환 전에 존을 {cfg.max_zones}개 이하로 정리해 주세요 "
                f"(현재 {zone_count}개)."
            ),
        )


def _payment_failed(exc: toss.TossError) -> HTTPException:
    if isinstance(exc, toss.TossClientError):
        logger.error("Toss client misconfigured: %s", exc.message)
        return HTTPException(
            status_code=exc.status_code or status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="결제 시스템이 아직 설정되지 않았습니다. 잠시 후 다시 시도해 주세요.",
        )
    return HTTPException(status_code=status.HTTP_402_PAYMENT_REQUIRED, detail=f"결제에 실패했습니다: {exc.message}")


async def _finalize_billing_change(db: AsyncSession, clinic: Clinic, sub: Subscription) -> SubscriptionOut:
    tier = effective_tier(sub)
    await enforce_entitlements(db, clinic.id, tier)
    await db.commit()
    await broadcast_clinic_zones(db, clinic, tier)
    return subscription_out(sub)


@router.get("/billing/subscription", response_model=SubscriptionOut)
async def get_subscription(clinic: Clinic = Depends(get_current_clinic)) -> SubscriptionOut:
    return subscription_out(require_subscription(clinic))


@router.post("/billing/toss/issue-key", response_model=SubscriptionOut)
async def issue_toss_billing_key(
    payload: TossIssueKeyRequest,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> SubscriptionOut:
    sub = require_subscription(clinic)
    await _guard_zone_count(db, clinic.id, payload.plan_tier)

    customer_key = customer_key_for(sub, clinic.id)
    try:
        issued = await toss.issue_billing_key(payload.auth_key, customer_key)
        await charge_and_start_period(
            db, sub, clinic.id, payload.plan_tier, payload.billing_cycle, issued.billing_key
        )
    except toss.TossError as exc:
        await db.rollback()
        raise _payment_failed(exc)

    sub.toss_billing_key_enc = encrypt_secret(issued.billing_key)
    return await _finalize_billing_change(db, clinic, sub)


@router.patch("/billing/plan", response_model=SubscriptionOut)
async def change_plan(
    payload: PlanChangeRequest,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> SubscriptionOut:
    sub = require_subscription(clinic)
    if not sub.toss_billing_key_enc:
        raise HTTPException(
            status_code=status.HTTP_402_PAYMENT_REQUIRED,
            detail="유료 플랜으로 전환하려면 먼저 결제 수단(카드)을 등록해 주세요.",
        )
    await _guard_zone_count(db, clinic.id, payload.plan_tier)

    current = effective_tier(sub)
    in_paid_period = current in PAID_TIERS and sub.status in ("active", "canceled")
    is_upgrade = TIER_RANK.get(payload.plan_tier, 0) > TIER_RANK.get(sub.plan_tier, 0)

    if not in_paid_period or is_upgrade:
        # New period (trial/expired/past_due) or tier upgrade: charge the new plan now.
        try:
            billing_key = decrypt_secret(sub.toss_billing_key_enc)
            await charge_and_start_period(db, sub, clinic.id, payload.plan_tier, payload.billing_cycle, billing_key)
        except toss.TossError as exc:
            await db.rollback()
            raise _payment_failed(exc)
        except Exception:
            await db.rollback()
            raise HTTPException(
                status_code=status.HTTP_402_PAYMENT_REQUIRED,
                detail="저장된 결제 수단을 사용할 수 없습니다. 카드를 다시 등록해 주세요.",
            )
    else:
        # Downgrade / cycle change within a paid period: switch now, next renewal bills the new price.
        sub.plan_tier = payload.plan_tier
        sub.billing_cycle = payload.billing_cycle
        sub.max_zones = get_plan_config(payload.plan_tier).max_zones
        sub.status = "active"
        sub.cancel_at_period_end = False

    return await _finalize_billing_change(db, clinic, sub)


@router.post("/billing/cancel", response_model=SubscriptionOut)
async def cancel_subscription(
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> SubscriptionOut:
    sub = require_subscription(clinic)
    if sub.status == "trialing" and sub.current_period_end is None:
        # Nothing is billed during the free trial; "cancel" would only end the trial early.
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="무료 체험 중에는 해지할 구독이 없습니다. 체험 기간이 끝나면 자동으로 결제되지 않습니다.",
        )
    tier = effective_tier(sub)
    period_end = as_utc(sub.current_period_end)
    keeps_access = (
        sub.status in ("active", "canceled")
        and tier in PAID_TIERS
        and period_end is not None
        and period_end >= utcnow()
    )
    if keeps_access:
        # Stop auto-renewal; access continues until current_period_end.
        sub.status = "active"
        sub.cancel_at_period_end = True
    else:
        sub.status = "canceled"
        sub.cancel_at_period_end = False
    return await _finalize_billing_change(db, clinic, sub)


@router.get("/billing/history", response_model=list[PaymentLogOut])
async def billing_history(
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> list[PaymentLogOut]:
    sub = require_subscription(clinic)
    res = await db.execute(
        select(PaymentLog)
        .where(PaymentLog.subscription_id == sub.id)
        .order_by(PaymentLog.paid_at.desc())
    )
    return [
        PaymentLogOut(
            id=p.id,
            order_id=p.order_id,
            plan_tier=p.plan_tier,
            billing_cycle=p.billing_cycle,
            amount_krw=p.amount_krw,
            status=p.status,
            receipt_url=p.receipt_url,
            paid_at=p.paid_at,
        )
        for p in res.scalars().all()
    ]
