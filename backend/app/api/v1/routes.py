from datetime import datetime, timedelta, timezone
from pathlib import Path
import secrets

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.api.deps import get_current_clinic, get_current_kiosk_device, get_current_user
from app.core.config import settings
from app.core.database import get_db
from app.core.security import (
    create_access_token,
    encrypt_secret,
    generate_device_token,
    generate_pairing_code,
    hash_device_token,
    hash_password,
    verify_password,
)
from app.models.entities import Clinic, KioskDevice, PaymentLog, Schedule, Subscription, User, Zone, utcnow
from app.schemas.dto import (
    AuthResponse,
    ClinicOut,
    ClinicUpdate,
    KioskBootstrapResponse,
    KioskPairRequest,
    KioskRegisterRequest,
    KioskRegisterResponse,
    LoginRequest,
    PaymentLogOut,
    PlanChangeRequest,
    ScheduleCreate,
    ScheduleOut,
    SignupRequest,
    SubscriptionOut,
    TossIssueKeyRequest,
    ZoneCreate,
    ZoneOut,
    ZoneUpdate,
)
from app.services.plans import calculate_charge_krw, get_feature_flags, get_plan_config
from app.ws.manager import ws_manager

router = APIRouter(prefix="/api/v1")


def _as_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt


def serialize_clinic(clinic: Clinic) -> ClinicOut:
    return ClinicOut(
        id=clinic.id,
        name=clinic.name,
        category=clinic.category,
        logo_url=clinic.logo_url,
        custom_notice=clinic.custom_notice,
        default_theme=clinic.default_theme,
        timezone=clinic.timezone,
    )


def serialize_schedule(schedule: Schedule) -> ScheduleOut:
    return ScheduleOut(
        id=schedule.id,
        zone_id=schedule.zone_id,
        days_of_week=list(schedule.days_of_week or []),
        start_time=schedule.start_time,
        space_mode=schedule.space_mode,
        masking_level=schedule.masking_level,
        piano_density=schedule.piano_density,
        is_playing=schedule.is_playing,
        is_active=schedule.is_active,
    )


def serialize_zone(zone: Zone) -> ZoneOut:
    device = zone.kiosk_device
    paired = bool(device and device.status == "paired")
    recently_seen = False
    if paired and device and device.last_seen_at:
        last_seen = _as_utc(device.last_seen_at)
        if last_seen and (utcnow() - last_seen) <= timedelta(seconds=12):
            recently_seen = True
    online = bool(paired and device and (ws_manager.is_kiosk_online(device.id) or recently_seen))
    return ZoneOut(
        id=zone.id,
        clinic_id=zone.clinic_id,
        name=zone.name,
        space_mode=zone.space_mode,
        masking_level=zone.masking_level,
        piano_density=zone.piano_density,
        master_volume=zone.master_volume,
        theme_override=zone.theme_override,
        fft_enabled=zone.fft_enabled,
        is_playing=zone.is_playing,
        paired=paired,
        device_online=online,
        schedules=[serialize_schedule(s) for s in (zone.schedules or [])],
    )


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


async def _create_clinic_account(
    db: AsyncSession,
    email: str,
    password: str,
    name: str,
    clinic_name: str,
    category: str = "counseling",
    locale: str = "ko",
) -> tuple[User, Clinic, Subscription]:
    user = User(
        email=email.lower().strip(),
        password_hash=hash_password(password),
        name=name.strip(),
        locale=locale,
    )
    db.add(user)
    await db.flush()

    clinic = Clinic(
        owner_id=user.id,
        name=clinic_name.strip(),
        category=category,
        custom_notice="대화 프라이버시 음향 보호 중 · 음성 녹음 기능 없음",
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

    default_schedule = Schedule(
        zone_id=default_zone.id,
        days_of_week=[1, 2, 3, 4, 5],
        start_time="09:00",
        space_mode="cloud",
        masking_level=65,
        piano_density=55,
        is_playing=True,
        is_active=True,
    )
    db.add(default_schedule)
    await db.commit()
    return user, clinic, sub


# ── Auth ──────────────────────────────────────────────────────────────────────


@router.post("/auth/signup", response_model=AuthResponse, status_code=status.HTTP_201_CREATED)
async def signup(payload: SignupRequest, db: AsyncSession = Depends(get_db)) -> AuthResponse:
    existing = await db.execute(select(User).where(User.email == payload.email.lower().strip()))
    if existing.scalar_one_or_none():
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="이미 가입된 이메일입니다.")

    user, clinic, sub = await _create_clinic_account(
        db=db,
        email=payload.email,
        password=payload.password,
        name=payload.name,
        clinic_name=payload.clinic_name,
        category=payload.category,
        locale=payload.locale,
    )
    token = create_access_token(user.id, clinic.id)
    return AuthResponse(
        access_token=token,
        user_id=user.id,
        email=user.email,
        name=user.name,
        clinic_id=clinic.id,
        clinic_name=clinic.name,
        plan_tier=sub.plan_tier,
    )


@router.post("/auth/login", response_model=AuthResponse)
async def login(payload: LoginRequest, db: AsyncSession = Depends(get_db)) -> AuthResponse:
    result = await db.execute(select(User).where(User.email == payload.email.lower().strip()))
    user = result.scalar_one_or_none()
    if not user or not verify_password(payload.password, user.password_hash):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="이메일 또는 비밀번호가 올바르지 않습니다.")

    clinic_res = await db.execute(
        select(Clinic).options(selectinload(Clinic.subscription)).where(Clinic.owner_id == user.id)
    )
    clinic = clinic_res.scalar_one()
    plan_tier = clinic.subscription.plan_tier if clinic.subscription else "solo"
    token = create_access_token(user.id, clinic.id)
    return AuthResponse(
        access_token=token,
        user_id=user.id,
        email=user.email,
        name=user.name,
        clinic_id=clinic.id,
        clinic_name=clinic.name,
        plan_tier=plan_tier,
    )


@router.post("/auth/demo", response_model=AuthResponse)
async def demo_login(db: AsyncSession = Depends(get_db)) -> AuthResponse:
    """One-click demo account for rapid evaluation of remote control and kiosk pairing."""
    demo_email = "demo@maumgyeol.kr"
    result = await db.execute(select(User).where(User.email == demo_email))
    user = result.scalar_one_or_none()
    if not user:
        user, clinic, sub = await _create_clinic_account(
            db=db,
            email=demo_email,
            password="demo-password-2026",
            name="김서연 원장",
            clinic_name="마음결 심리상담센터",
            category="counseling",
        )
        zone2 = Zone(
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
        db.add(zone2)
        await db.commit()
        plan_tier = sub.plan_tier
    else:
        clinic_res = await db.execute(
            select(Clinic).options(selectinload(Clinic.subscription)).where(Clinic.owner_id == user.id)
        )
        clinic = clinic_res.scalar_one()
        plan_tier = clinic.subscription.plan_tier if clinic.subscription else "trial"

    token = create_access_token(user.id, clinic.id)
    return AuthResponse(
        access_token=token,
        user_id=user.id,
        email=user.email,
        name=user.name,
        clinic_id=clinic.id,
        clinic_name=clinic.name,
        plan_tier=plan_tier,
    )


@router.get("/auth/me")
async def auth_me(
    user: User = Depends(get_current_user),
    clinic: Clinic = Depends(get_current_clinic),
) -> dict:
    return {
        "user": {"id": user.id, "email": user.email, "name": user.name, "locale": user.locale},
        "clinic": serialize_clinic(clinic).model_dump(),
        "plan_tier": clinic.subscription.plan_tier if clinic.subscription else "solo",
    }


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
    plan_tier = clinic.subscription.plan_tier if clinic.subscription else "solo"
    plan_cfg = get_plan_config(plan_tier)

    if payload.name is not None:
        clinic.name = payload.name.strip()
    if payload.category is not None:
        clinic.category = payload.category
    if payload.default_theme is not None:
        clinic.default_theme = payload.default_theme
    if payload.custom_notice is not None:
        if not plan_cfg.custom_branding:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="안심 디스플레이 문구 커스텀은 Clinic 플랜에서 지원됩니다.",
            )
        clinic.custom_notice = payload.custom_notice.strip()

    await db.commit()
    await db.refresh(clinic)

    # Push updated branding to all paired kiosks
    zones_res = await db.execute(
        select(Zone)
        .options(selectinload(Zone.kiosk_device), selectinload(Zone.schedules))
        .where(Zone.clinic_id == clinic.id)
    )
    clinic_out = serialize_clinic(clinic).model_dump()
    for z in zones_res.scalars().all():
        device_id = z.kiosk_device.id if (z.kiosk_device and z.kiosk_device.status == "paired") else None
        await ws_manager.broadcast_zone_state(
            clinic.id,
            device_id,
            serialize_zone(z).model_dump(),
            clinic_out,
            [serialize_schedule(s).model_dump() for s in z.schedules],
        )

    return serialize_clinic(clinic)


@router.post("/clinics/me/logo", response_model=ClinicOut)
async def upload_clinic_logo(
    file: UploadFile = File(...),
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> ClinicOut:
    plan_tier = clinic.subscription.plan_tier if clinic.subscription else "solo"
    if not get_plan_config(plan_tier).custom_branding:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="병원 로고 커스텀은 Clinic 플랜에서 지원됩니다.",
        )

    allowed_exts = {".png", ".jpg", ".jpeg", ".webp", ".svg"}
    ext = Path(file.filename or "logo.png").suffix.lower()
    if ext not in allowed_exts:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="PNG, JPG, WEBP, SVG 이미지만 업로드 가능합니다.")

    content = await file.read()
    if len(content) > 2 * 1024 * 1024:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="로고 파일은 2MB 이하만 지원합니다.")

    upload_dir = Path(settings.upload_dir)
    upload_dir.mkdir(parents=True, exist_ok=True)
    filename = f"clinic_{clinic.id}_{secrets.token_hex(4)}{ext}"
    (upload_dir / filename).write_bytes(content)

    clinic.logo_url = f"/uploads/{filename}"
    await db.commit()
    await db.refresh(clinic)
    return serialize_clinic(clinic)


# ── Zones ─────────────────────────────────────────────────────────────────────


@router.get("/zones", response_model=list[ZoneOut])
async def list_zones(
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> list[ZoneOut]:
    res = await db.execute(
        select(Zone)
        .options(selectinload(Zone.kiosk_device), selectinload(Zone.schedules))
        .where(Zone.clinic_id == clinic.id)
        .order_by(Zone.name.asc())
    )
    return [serialize_zone(z) for z in res.scalars().all()]


@router.post("/zones", response_model=ZoneOut, status_code=status.HTTP_201_CREATED)
async def create_zone(
    payload: ZoneCreate,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> ZoneOut:
    sub = clinic.subscription
    max_zones = sub.max_zones if sub else 1
    existing_res = await db.execute(select(Zone).where(Zone.clinic_id == clinic.id))
    current_count = len(existing_res.scalars().all())
    if current_count >= max_zones:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"현재 플랜은 최대 {max_zones}개 공간까지 지원합니다. Clinic 플랜으로 업그레이드해 주세요.",
        )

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

    full_zone = await _load_zone_full(db, zone.id, clinic.id)
    assert full_zone is not None
    return serialize_zone(full_zone)


@router.patch("/zones/{zone_id}", response_model=ZoneOut)
async def update_zone(
    zone_id: str,
    payload: ZoneUpdate,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> ZoneOut:
    zone = await _load_zone_full(db, zone_id, clinic.id)
    if not zone:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="존을 찾을 수 없습니다.")

    plan_tier = clinic.subscription.plan_tier if clinic.subscription else "solo"
    if payload.fft_enabled is True and not get_plan_config(plan_tier).local_fft:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="선택적 로컬 FFT 감응 모드는 Clinic 플랜에서 지원됩니다.",
        )

    updates = payload.model_dump(exclude_unset=True)
    for field, value in updates.items():
        setattr(zone, field, value)
    await db.commit()

    zone = await _load_zone_full(db, zone_id, clinic.id)
    assert zone is not None
    zone_out = serialize_zone(zone)
    device_id = zone.kiosk_device.id if (zone.kiosk_device and zone.kiosk_device.status == "paired") else None

    await ws_manager.broadcast_zone_state(
        clinic.id,
        device_id,
        zone_out.model_dump(),
        serialize_clinic(clinic).model_dump(),
        [serialize_schedule(s).model_dump() for s in zone.schedules],
    )
    return zone_out


@router.delete("/zones/{zone_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_zone(
    zone_id: str,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> None:
    zone = await _load_zone_full(db, zone_id, clinic.id)
    if not zone:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="존을 찾을 수 없습니다.")

    if zone.kiosk_device:
        device_id = zone.kiosk_device.id
        zone.kiosk_device.status = "revoked"
        zone.kiosk_device.zone_id = None
        await ws_manager.notify_unpaired(device_id, clinic.id, zone.id)

    await db.delete(zone)
    await db.commit()


# ── Kiosk Zero-Login Pairing ──────────────────────────────────────────────────


@router.post("/kiosks/register", response_model=KioskRegisterResponse, status_code=status.HTTP_201_CREATED)
async def register_kiosk(
    payload: KioskRegisterRequest,
    db: AsyncSession = Depends(get_db),
) -> KioskRegisterResponse:
    raw_token = generate_device_token()
    code = generate_pairing_code()
    for _ in range(5):
        exists = await db.execute(select(KioskDevice).where(KioskDevice.pairing_code == code))
        if not exists.scalar_one_or_none():
            break
        code = generate_pairing_code()

    expires_at = utcnow() + timedelta(minutes=10)
    device = KioskDevice(
        device_token_hash=hash_device_token(raw_token),
        pairing_code=code,
        pairing_expires_at=expires_at,
        status="unpaired",
        user_agent=payload.user_agent,
        last_seen_at=utcnow(),
    )
    db.add(device)
    await db.commit()
    await db.refresh(device)

    return KioskRegisterResponse(
        device_id=device.id,
        device_token=raw_token,
        pairing_code=code,
        pairing_expires_at=expires_at,
    )


@router.post("/kiosks/pair", response_model=ZoneOut)
async def pair_kiosk(
    payload: KioskPairRequest,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> ZoneOut:
    zone = await _load_zone_full(db, payload.zone_id, clinic.id)
    if not zone:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="연결할 존을 찾을 수 없습니다.")

    dev_res = await db.execute(
        select(KioskDevice).where(
            KioskDevice.pairing_code == payload.pairing_code.strip(),
            KioskDevice.status == "unpaired",
        )
    )
    device = dev_res.scalar_one_or_none()
    if not device:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="유효하지 않은 6자리 페어링 코드입니다.")

    expires_at = _as_utc(device.pairing_expires_at)
    if expires_at and expires_at < utcnow():
        raise HTTPException(status_code=status.HTTP_410_GONE, detail="페어링 코드가 만료되었습니다. 태블릿을 새로고침해 주세요.")

    # Revoke previous device paired to this zone if present
    if zone.kiosk_device and zone.kiosk_device.id != device.id:
        old_id = zone.kiosk_device.id
        zone.kiosk_device.status = "revoked"
        zone.kiosk_device.zone_id = None
        await db.flush()
        await ws_manager.notify_unpaired(old_id, clinic.id, zone.id)

    device.zone_id = zone.id
    device.status = "paired"
    device.pairing_code = None
    device.pairing_expires_at = None
    device.last_seen_at = utcnow()
    await db.commit()

    zone = await _load_zone_full(db, zone.id, clinic.id)
    assert zone is not None
    zone_out = serialize_zone(zone)

    await ws_manager.notify_pairing_completed(
        device_id=device.id,
        clinic_id=clinic.id,
        zone_payload=zone_out.model_dump(),
        clinic_payload=serialize_clinic(clinic).model_dump(),
        schedules_payload=[serialize_schedule(s).model_dump() for s in zone.schedules],
    )
    return zone_out


@router.post("/kiosks/{zone_id}/unpair", response_model=ZoneOut)
async def unpair_kiosk(
    zone_id: str,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> ZoneOut:
    zone = await _load_zone_full(db, zone_id, clinic.id)
    if not zone:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="존을 찾을 수 없습니다.")

    if zone.kiosk_device:
        old_id = zone.kiosk_device.id
        zone.kiosk_device.status = "revoked"
        zone.kiosk_device.zone_id = None
        await db.commit()
        await ws_manager.notify_unpaired(old_id, clinic.id, zone.id)

    zone = await _load_zone_full(db, zone_id, clinic.id)
    assert zone is not None
    return serialize_zone(zone)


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

    clinic_res = await db.execute(select(Clinic).where(Clinic.id == zone.clinic_id))
    clinic = clinic_res.scalar_one()
    return KioskBootstrapResponse(
        paired=True,
        device_id=device.id,
        zone=serialize_zone(zone),
        clinic=serialize_clinic(clinic),
        schedules=[serialize_schedule(s) for s in zone.schedules],
    )


# ── Schedules ─────────────────────────────────────────────────────────────────


@router.get("/zones/{zone_id}/schedules", response_model=list[ScheduleOut])
async def list_schedules(
    zone_id: str,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> list[ScheduleOut]:
    zone = await _load_zone_full(db, zone_id, clinic.id)
    if not zone:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="존을 찾을 수 없습니다.")
    return [serialize_schedule(s) for s in zone.schedules]


@router.post("/zones/{zone_id}/schedules", response_model=ScheduleOut, status_code=status.HTTP_201_CREATED)
async def create_schedule(
    zone_id: str,
    payload: ScheduleCreate,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> ScheduleOut:
    plan_tier = clinic.subscription.plan_tier if clinic.subscription else "solo"
    if not get_plan_config(plan_tier).schedules:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="영업시간 자동 스케줄러는 Clinic 플랜에서 지원됩니다.",
        )

    zone = await _load_zone_full(db, zone_id, clinic.id)
    if not zone:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="존을 찾을 수 없습니다.")

    schedule = Schedule(
        zone_id=zone.id,
        days_of_week=payload.days_of_week,
        start_time=payload.start_time,
        space_mode=payload.space_mode,
        masking_level=payload.masking_level,
        piano_density=payload.piano_density,
        is_playing=payload.is_playing,
        is_active=payload.is_active,
    )
    db.add(schedule)
    await db.commit()
    await db.refresh(schedule)

    zone = await _load_zone_full(db, zone_id, clinic.id)
    assert zone is not None
    device_id = zone.kiosk_device.id if (zone.kiosk_device and zone.kiosk_device.status == "paired") else None
    await ws_manager.broadcast_zone_state(
        clinic.id,
        device_id,
        serialize_zone(zone).model_dump(),
        serialize_clinic(clinic).model_dump(),
        [serialize_schedule(s).model_dump() for s in zone.schedules],
    )
    return serialize_schedule(schedule)


@router.delete("/zones/{zone_id}/schedules/{schedule_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_schedule(
    zone_id: str,
    schedule_id: str,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> None:
    zone = await _load_zone_full(db, zone_id, clinic.id)
    if not zone:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="존을 찾을 수 없습니다.")

    res = await db.execute(select(Schedule).where(Schedule.id == schedule_id, Schedule.zone_id == zone.id))
    schedule = res.scalar_one_or_none()
    if not schedule:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="스케줄을 찾을 수 없습니다.")

    await db.delete(schedule)
    await db.commit()


# ── Billing (TossPayments Sandbox-Ready) ──────────────────────────────────────


@router.get("/billing/subscription", response_model=SubscriptionOut)
async def get_subscription(clinic: Clinic = Depends(get_current_clinic)) -> SubscriptionOut:
    sub = clinic.subscription
    assert sub is not None
    return SubscriptionOut(
        plan_tier=sub.plan_tier,
        billing_cycle=sub.billing_cycle,
        status=sub.status,
        max_zones=sub.max_zones,
        trial_ends_at=sub.trial_ends_at,
        current_period_end=sub.current_period_end,
        has_billing_key=bool(sub.toss_billing_key_enc),
        features=get_feature_flags(sub.plan_tier),
    )


@router.post("/billing/toss/issue-key", response_model=SubscriptionOut)
async def issue_toss_billing_key(
    payload: TossIssueKeyRequest,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> SubscriptionOut:
    sub = clinic.subscription
    assert sub is not None

    cfg = get_plan_config(payload.plan_tier)
    amount = calculate_charge_krw(payload.plan_tier, payload.billing_cycle)
    period_days = 365 if payload.billing_cycle == "yearly" else 30

    # Sandbox billing key exchange (swap with live TossPayments POST /v1/billing/authorizations/issue in prod)
    simulated_billing_key = f"bk_toss_{secrets.token_hex(12)}"
    sub.toss_customer_key = payload.customer_key
    sub.toss_billing_key_enc = encrypt_secret(simulated_billing_key)
    sub.plan_tier = payload.plan_tier
    sub.billing_cycle = payload.billing_cycle
    sub.status = "active"
    sub.max_zones = cfg.max_zones
    sub.current_period_end = utcnow() + timedelta(days=period_days)

    log = PaymentLog(
        subscription_id=sub.id,
        order_id=f"cm_ord_{secrets.token_hex(6)}",
        payment_key=f"tgen_{secrets.token_hex(8)}",
        plan_tier=payload.plan_tier,
        billing_cycle=payload.billing_cycle,
        amount_krw=amount,
        status="DONE",
        receipt_url="https://dashboard.tosspayments.com/receipt/sandbox",
    )
    db.add(log)
    await db.commit()
    await db.refresh(sub)

    return SubscriptionOut(
        plan_tier=sub.plan_tier,
        billing_cycle=sub.billing_cycle,
        status=sub.status,
        max_zones=sub.max_zones,
        trial_ends_at=sub.trial_ends_at,
        current_period_end=sub.current_period_end,
        has_billing_key=True,
        features=get_feature_flags(sub.plan_tier),
    )


@router.patch("/billing/plan", response_model=SubscriptionOut)
async def change_plan(
    payload: PlanChangeRequest,
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> SubscriptionOut:
    sub = clinic.subscription
    assert sub is not None
    cfg = get_plan_config(payload.plan_tier)

    zones_res = await db.execute(select(Zone).where(Zone.clinic_id == clinic.id))
    zones = zones_res.scalars().all()
    if len(zones) > cfg.max_zones:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Solo 플랜 전환 전에 존을 {cfg.max_zones}개 이하로 정리해 주세요 (현재 {len(zones)}개).",
        )

    sub.plan_tier = payload.plan_tier
    sub.billing_cycle = payload.billing_cycle
    sub.max_zones = cfg.max_zones
    if sub.status == "canceled":
        sub.status = "active"
    await db.commit()
    await db.refresh(sub)

    return SubscriptionOut(
        plan_tier=sub.plan_tier,
        billing_cycle=sub.billing_cycle,
        status=sub.status,
        max_zones=sub.max_zones,
        trial_ends_at=sub.trial_ends_at,
        current_period_end=sub.current_period_end,
        has_billing_key=bool(sub.toss_billing_key_enc),
        features=get_feature_flags(sub.plan_tier),
    )


@router.post("/billing/cancel", response_model=SubscriptionOut)
async def cancel_subscription(
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> SubscriptionOut:
    sub = clinic.subscription
    assert sub is not None
    sub.status = "canceled"
    await db.commit()
    await db.refresh(sub)
    return SubscriptionOut(
        plan_tier=sub.plan_tier,
        billing_cycle=sub.billing_cycle,
        status=sub.status,
        max_zones=sub.max_zones,
        trial_ends_at=sub.trial_ends_at,
        current_period_end=sub.current_period_end,
        has_billing_key=bool(sub.toss_billing_key_enc),
        features=get_feature_flags(sub.plan_tier),
    )


@router.get("/billing/history", response_model=list[PaymentLogOut])
async def billing_history(
    clinic: Clinic = Depends(get_current_clinic),
    db: AsyncSession = Depends(get_db),
) -> list[PaymentLogOut]:
    sub = clinic.subscription
    assert sub is not None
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
