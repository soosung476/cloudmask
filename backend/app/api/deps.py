import logging

from fastapi import Depends, Header, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.api.serializers import broadcast_clinic_zones
from app.core.database import get_db
from app.core.security import decode_access_token, hash_device_token
from app.models.entities import Clinic, KioskDevice, User
from app.services.billing import enforce_entitlements, renew_if_due
from app.services.plans import effective_tier

logger = logging.getLogger("cloudmask.deps")

bearer_scheme = HTTPBearer(auto_error=False)


async def get_current_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    db: AsyncSession = Depends(get_db),
) -> User:
    if not credentials:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="인증 토큰이 필요합니다.")
    payload = decode_access_token(credentials.credentials)
    if not payload or not payload.get("sub"):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="유효하지 않은 토큰입니다.")

    result = await db.execute(select(User).where(User.id == payload["sub"]))
    user = result.scalar_one_or_none()
    if not user:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="사용자를 찾을 수 없습니다.")
    return user


async def load_owned_clinic(db: AsyncSession, user_id: str) -> Clinic | None:
    result = await db.execute(
        select(Clinic)
        .options(selectinload(Clinic.subscription))
        .where(Clinic.owner_id == user_id)
        .order_by(Clinic.created_at.asc())
        .limit(1)
        .execution_options(populate_existing=True)
    )
    return result.scalar_one_or_none()


async def sync_subscription_state(db: AsyncSession, clinic: Clinic) -> str:
    """Run lazy renewal + entitlement enforcement. Returns the effective tier."""
    changed = False
    if clinic.subscription is not None:
        changed = await renew_if_due(db, clinic.subscription)
    tier = effective_tier(clinic.subscription)
    disabled = await enforce_entitlements(db, clinic.id, tier)
    if changed or disabled:
        await db.commit()
    if disabled:
        await broadcast_clinic_zones(db, clinic, tier)
    return tier


async def get_current_clinic(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> Clinic:
    clinic = await load_owned_clinic(db, user.id)
    if not clinic:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="등록된 공간 정보가 없습니다.")
    try:
        await sync_subscription_state(db, clinic)
    except IntegrityError:
        # A concurrent request already recorded this renewal; use its result.
        await db.rollback()
        clinic = await load_owned_clinic(db, user.id)
        if not clinic:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="등록된 공간 정보가 없습니다.")
    return clinic


def require_subscription(clinic: Clinic):
    sub = clinic.subscription
    if sub is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="구독 정보를 찾을 수 없습니다.")
    return sub


async def get_current_kiosk_device(
    x_device_token: str | None = Header(default=None, alias="X-Device-Token"),
    db: AsyncSession = Depends(get_db),
) -> KioskDevice:
    if not x_device_token:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="기기 토큰이 필요합니다.")
    token_hash = hash_device_token(x_device_token)
    result = await db.execute(select(KioskDevice).where(KioskDevice.device_token_hash == token_hash))
    device = result.scalar_one_or_none()
    if not device or device.status == "revoked":
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="연결이 해제되었거나 유효하지 않은 기기입니다.")
    return device
