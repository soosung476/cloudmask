"""Tiny in-memory sliding-window rate limiter.

Good enough for a single-process deployment; swap for Redis when scaling horizontally.
"""

import threading
import time
from collections import deque
from collections.abc import Awaitable, Callable

from fastapi import HTTPException, Request, status

from app.core.config import settings


class InMemoryRateLimiter:
    def __init__(self, max_keys: int = 10_000) -> None:
        self._hits: dict[str, deque[float]] = {}
        self._lock = threading.Lock()
        self._max_keys = max_keys

    def hit(self, key: str, limit: int, window_seconds: float, now: float | None = None) -> tuple[bool, float]:
        """Record a hit. Returns (allowed, retry_after_seconds)."""
        now = time.monotonic() if now is None else now
        cutoff = now - window_seconds
        with self._lock:
            bucket = self._hits.get(key)
            if bucket is None:
                if len(self._hits) >= self._max_keys:
                    self._prune(cutoff)
                bucket = self._hits[key] = deque()
            while bucket and bucket[0] <= cutoff:
                bucket.popleft()
            if len(bucket) >= limit:
                return False, max(0.0, bucket[0] + window_seconds - now)
            bucket.append(now)
            return True, 0.0

    def _prune(self, cutoff: float) -> None:
        for key in [k for k, b in self._hits.items() if not b or b[-1] <= cutoff]:
            self._hits.pop(key, None)

    def reset(self) -> None:
        with self._lock:
            self._hits.clear()


rate_limiter = InMemoryRateLimiter()


def client_ip(request: Request) -> str:
    if settings.trust_proxy_headers:
        forwarded = request.headers.get("x-forwarded-for")
        if forwarded:
            parts = [p.strip() for p in forwarded.split(",") if p.strip()]
            if parts:
                return parts[-1]
    return request.client.host if request.client else "unknown"


def enforce_rate_limit(key: str, limit_setting: str) -> None:
    """Record a hit for `key` and raise 429 once the configured limit is exceeded.

    `limit_setting` names a Settings attribute so tests can tune it at runtime.
    """
    if not settings.rate_limit_enabled:
        return
    limit = int(getattr(settings, limit_setting))
    allowed, retry_after = rate_limiter.hit(key, limit, settings.rate_limit_window_seconds)
    if not allowed:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.",
            headers={"Retry-After": str(int(retry_after) + 1)},
        )


def rate_limit(bucket: str, limit_setting: str) -> Callable[[Request], Awaitable[None]]:
    """FastAPI dependency factory: per-client-IP bucket."""

    async def _dependency(request: Request) -> None:
        enforce_rate_limit(f"{bucket}:{client_ip(request)}", limit_setting)

    return _dependency
