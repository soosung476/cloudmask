"""TossPayments automatic-billing (빌링) integration.

Two modes (``settings.toss_mode``):

* ``sandbox`` – deterministic offline simulation used for local dev, demos and tests.
  ``auth_key`` values containing ``"fail"`` simulate a card rejection, and charges for
  billing keys created from such keys are never issued.
* ``api`` – real HTTP calls to TossPayments. Works with both ``test_sk_`` (Toss test
  environment) and ``live_sk_`` secret keys. Fails closed: without ``TOSS_SECRET_KEY`` every
  call raises :class:`TossClientError` (HTTP 503) instead of falling back to the sandbox.

Docs: https://docs.tosspayments.com/reference#자동결제
"""

import base64
import hashlib
from dataclasses import dataclass
from datetime import datetime, timezone

import httpx

from app.core.config import settings

SANDBOX_RECEIPT_URL = "https://dashboard.tosspayments.com/receipt/sandbox"


class TossError(Exception):
    def __init__(self, code: str, message: str, status_code: int | None = None) -> None:
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message
        self.status_code = status_code


class TossClientError(TossError):
    """Server-side misconfiguration of the Toss client (never a card/customer problem)."""

    def __init__(self, message: str, status_code: int = 503, code: str = "TOSS_NOT_CONFIGURED") -> None:
        super().__init__(code, message, status_code)


@dataclass(frozen=True)
class BillingKeyResult:
    billing_key: str
    customer_key: str
    card_company: str | None = None
    card_number: str | None = None


@dataclass(frozen=True)
class ChargeResult:
    payment_key: str
    order_id: str
    status: str
    amount: int
    receipt_url: str | None
    approved_at: datetime


def is_sandbox() -> bool:
    """True only when sandbox mode is explicitly configured.

    Fail closed: ``TOSS_MODE=api`` without a secret key must never silently fall back to the
    sandbox simulation (which would activate paid plans without charging anyone).
    """
    if settings.toss_mode == "sandbox":
        return True
    if not (settings.toss_secret_key or "").strip():
        raise TossClientError("TOSS_SECRET_KEY is required when TOSS_MODE=api", status_code=503)
    return False


def _digest(*parts: str, length: int = 24) -> str:
    return hashlib.sha256("|".join(parts).encode("utf-8")).hexdigest()[:length]


def _auth_header() -> dict[str, str]:
    token = base64.b64encode(f"{settings.toss_secret_key}:".encode("utf-8")).decode("ascii")
    return {"Authorization": f"Basic {token}", "Content-Type": "application/json"}


async def _post(path: str, body: dict) -> dict:
    url = settings.toss_api_base.rstrip("/") + path
    try:
        async with httpx.AsyncClient(timeout=settings.toss_timeout_seconds) as client:
            res = await client.post(url, json=body, headers=_auth_header())
    except httpx.HTTPError as exc:
        raise TossError("NETWORK_ERROR", f"TossPayments 연결 실패: {exc.__class__.__name__}") from exc
    try:
        data = res.json()
    except ValueError:
        data = {}
    if res.status_code >= 400:
        raise TossError(
            str(data.get("code") or "TOSS_ERROR"),
            str(data.get("message") or "결제 처리 중 오류가 발생했습니다."),
            res.status_code,
        )
    return data


async def issue_billing_key(auth_key: str, customer_key: str) -> BillingKeyResult:
    """Exchange the authKey from the Toss billing-auth widget for a reusable billing key."""
    if is_sandbox():
        if "fail" in auth_key.lower():
            raise TossError("INVALID_CARD", "카드 인증에 실패했습니다. (sandbox)", 400)
        return BillingKeyResult(
            billing_key=f"bk_sandbox_{_digest(customer_key, auth_key)}",
            customer_key=customer_key,
            card_company="SANDBOX",
            card_number="4330****1234***",
        )

    data = await _post("/v1/billing/authorizations/issue", {"authKey": auth_key, "customerKey": customer_key})
    billing_key = data.get("billingKey")
    if not billing_key:
        raise TossError("INVALID_RESPONSE", "빌링키 발급 응답이 올바르지 않습니다.")
    card = data.get("card") or {}
    return BillingKeyResult(
        billing_key=billing_key,
        customer_key=data.get("customerKey", customer_key),
        card_company=data.get("cardCompany") or card.get("issuerCode"),
        card_number=data.get("cardNumber") or card.get("number"),
    )


async def charge_billing_key(
    billing_key: str,
    customer_key: str,
    amount: int,
    order_id: str,
    order_name: str,
) -> ChargeResult:
    """Charge a stored billing key (자동결제 승인)."""
    if amount <= 0:
        raise TossError("INVALID_AMOUNT", "결제 금액이 올바르지 않습니다.", 400)

    if is_sandbox():
        if "fail" in billing_key.lower():
            raise TossError("REJECT_CARD_PAYMENT", "카드 결제가 거절되었습니다. (sandbox)", 400)
        return ChargeResult(
            payment_key=f"pk_sandbox_{_digest(billing_key, order_id, str(amount), length=20)}",
            order_id=order_id,
            status="DONE",
            amount=amount,
            receipt_url=SANDBOX_RECEIPT_URL,
            approved_at=datetime.now(timezone.utc),
        )

    data = await _post(
        f"/v1/billing/{billing_key}",
        {"customerKey": customer_key, "amount": amount, "orderId": order_id, "orderName": order_name},
    )
    status = str(data.get("status") or "")
    if status != "DONE":
        raise TossError("PAYMENT_NOT_DONE", f"결제가 완료되지 않았습니다 (status={status or 'unknown'}).")
    approved_raw = data.get("approvedAt")
    try:
        approved_at = datetime.fromisoformat(approved_raw) if approved_raw else datetime.now(timezone.utc)
    except ValueError:
        approved_at = datetime.now(timezone.utc)
    receipt = data.get("receipt") or {}
    return ChargeResult(
        payment_key=str(data.get("paymentKey") or ""),
        order_id=str(data.get("orderId") or order_id),
        status=status,
        amount=int(data.get("totalAmount") or amount),
        receipt_url=receipt.get("url"),
        approved_at=approved_at,
    )
