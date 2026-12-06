"""Subscription lifecycle: charging, renewal, cancellation and entitlement enforcement."""

import logging
import secrets
from datetime import datetime

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import decrypt_secret
from app.models.entities import PaymentLog, Subscription, Zone, utcnow
from app.schemas.dto import SubscriptionOut
from app.services import toss
from app.services.plans import (
    PAID_TIERS,
    as_utc,
    billing_period,
    calculate_charge_krw,
    effective_tier,
    get_feature_flags,
    get_plan_config,
)

logger = logging.getLogger("cloudmask.billing")


def subscription_out(sub: Subscription, now: datetime | None = None) -> SubscriptionOut:
    tier = effective_tier(sub, now)
    return SubscriptionOut(
        plan_tier=sub.plan_tier,
        effective_tier=tier,
        billing_cycle=sub.billing_cycle,
        status=sub.status,
        max_zones=get_plan_config(tier).max_zones,
        trial_ends_at=sub.trial_ends_at,
        current_period_end=sub.current_period_end,
        cancel_at_period_end=bool(sub.cancel_at_period_end),
        has_billing_key=bool(sub.toss_billing_key_enc),
        features=get_feature_flags(tier),
    )


def customer_key_for(sub: Subscription, clinic_id: str) -> str:
    """Server-owned Toss customerKey. Never taken from client input."""
    if not sub.toss_customer_key:
        sub.toss_customer_key = f"cust_{clinic_id[:12]}"
    return sub.toss_customer_key


async def count_zones(db: AsyncSession, clinic_id: str) -> int:
    res = await db.execute(select(Zone.id).where(Zone.clinic_id == clinic_id))
    return len(res.scalars().all())


async def enforce_entitlements(db: AsyncSession, clinic_id: str, tier: str) -> list[str]:
    """Persistently switch off features the tier does not include. Returns affected zone ids."""
    if get_plan_config(tier).local_fft:
        return []
    res = await db.execute(select(Zone).where(Zone.clinic_id == clinic_id, Zone.fft_enabled.is_(True)))
    zones = list(res.scalars().all())
    for zone in zones:
        zone.fft_enabled = False
    return [z.id for z in zones]


def _order_name(tier: str, cycle: str) -> str:
    return f"CloudMask {tier.capitalize()} ({'연간' if cycle == 'yearly' else '월간'})"


async def charge_and_start_period(
    db: AsyncSession,
    sub: Subscription,
    clinic_id: str,
    tier: str,
    cycle: str,
    billing_key: str,
    now: datetime | None = None,
) -> PaymentLog:
    """Charge the first period of `tier` and activate it. Raises toss.TossError on failure
    (in which case the subscription is left untouched)."""
    now = now or utcnow()
    amount = calculate_charge_krw(tier, cycle)
    order_id = f"cm_ord_{secrets.token_hex(10)}"
    result = await toss.charge_billing_key(
        billing_key=billing_key,
        customer_key=customer_key_for(sub, clinic_id),
        amount=amount,
        order_id=order_id,
        order_name=_order_name(tier, cycle),
    )
    cfg = get_plan_config(tier)
    sub.plan_tier = tier
    sub.billing_cycle = cycle
    sub.status = "active"
    sub.cancel_at_period_end = False
    sub.max_zones = cfg.max_zones
    sub.current_period_end = now + billing_period(cycle)
    log = PaymentLog(
        subscription_id=sub.id,
        order_id=result.order_id,
        payment_key=result.payment_key,
        plan_tier=tier,
        billing_cycle=cycle,
        amount_krw=result.amount,
        status=result.status,
        receipt_url=result.receipt_url,
    )
    db.add(log)
    return log


async def renew_if_due(db: AsyncSession, sub: Subscription, now: datetime | None = None) -> bool:
    """Lazy auto-renewal for an active paid subscription whose period has ended.

    Returns True when the subscription row was modified (caller commits).
    """
    now = now or utcnow()
    if sub.status != "active" or sub.plan_tier not in PAID_TIERS:
        return False
    period_end = as_utc(sub.current_period_end)
    if period_end is None or period_end >= now:
        return False

    # Serialize concurrent renewals on Postgres (no-op on SQLite).
    locked = await db.execute(
        select(Subscription)
        .where(Subscription.id == sub.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    sub = locked.scalar_one()
    period_end = as_utc(sub.current_period_end)
    if sub.status != "active" or period_end is None or period_end >= now:
        return False

    if sub.cancel_at_period_end or not sub.toss_billing_key_enc:
        sub.status = "canceled"
        sub.cancel_at_period_end = False
        return True

    # Deterministic order id → Toss and our unique constraint both reject a double charge.
    order_id = f"cm_renew_{sub.id.replace('-', '')[:16]}_{period_end:%Y%m%d%H%M%S}"
    try:
        result = await toss.charge_billing_key(
            billing_key=decrypt_secret(sub.toss_billing_key_enc),
            customer_key=sub.toss_customer_key or f"cust_{sub.clinic_id[:12]}",
            amount=calculate_charge_krw(sub.plan_tier, sub.billing_cycle),
            order_id=order_id,
            order_name=_order_name(sub.plan_tier, sub.billing_cycle),
        )
    except toss.TossClientError:
        # Our own misconfiguration (e.g. missing secret key): not the customer's fault, so the
        # subscription is left untouched and renewal is retried once billing is configured.
        logger.error("Renewal skipped for subscription %s: Toss client is not configured", sub.id)
        return False
    except toss.TossError as exc:
        if exc.code in {"ALREADY_PROCESSED_PAYMENT", "DUPLICATED_ORDER_ID"}:
            return False
        logger.warning("Renewal charge failed for subscription %s: %s", sub.id, exc)
        sub.status = "past_due"
        return True
    except Exception:  # e.g. undecryptable billing key after a secret rotation
        logger.exception("Renewal failed for subscription %s", sub.id)
        sub.status = "past_due"
        return True

    period = billing_period(sub.billing_cycle)
    new_end = period_end + period
    if new_end < now:
        new_end = now + period
    sub.current_period_end = new_end
    db.add(
        PaymentLog(
            subscription_id=sub.id,
            order_id=result.order_id,
            payment_key=result.payment_key,
            plan_tier=sub.plan_tier,
            billing_cycle=sub.billing_cycle,
            amount_krw=result.amount,
            status=result.status,
            receipt_url=result.receipt_url,
        )
    )
    return True
