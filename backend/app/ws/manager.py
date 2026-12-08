import asyncio
import logging
import re
import secrets
import time
from collections import defaultdict
from dataclasses import dataclass

from fastapi import WebSocket

from app.core.ratelimit import InMemoryRateLimiter

logger = logging.getLogger("cloudmask.ws")

AUDIO_STATES = {"running", "locked", "suspended", "degraded"}

# Application close codes. Revoked/unpaired kiosks get 4401 too: the kiosk client treats
# 4401 as "token revoked → re-register", which is exactly what an unpaired kiosk must do.
WS_CLOSE_UNAUTHORIZED = 4401
WS_CLOSE_UNPAIRED = WS_CLOSE_UNAUTHORIZED
WS_CLOSE_REPLACED = 4409

# Room Calibration AI (docs/ROOM_CALIBRATION_AI_DESIGN.md §6.5).
# Measuring phase: sliding idle lease (120 s) under a hard cap from session start (180 s) — the
# kiosk microphone is never held open longer than that.
CALIBRATION_TTL_SECONDS = 120.0
CALIBRATION_MEASURING_TTL_SECONDS = 180.0
# Tuning phase (after a validated CALIBRATION_RESULT): the mic is released, only the A/B draft lives on.
CALIBRATION_TUNING_TTL_SECONDS = 600.0
# Mode B: the initiating phone may drop (walk into the counseling room, Wi-Fi handover) and resume.
CALIBRATION_REMOTE_GRACE_SECONDS = 15.0
CALIBRATION_GRACE_STAGES = frozenset({"awaiting_room_placement", "measuring_leakage"})
# CALIBRATION_START rate limit per zone (sessions actually started).
CALIBRATION_START_LIMIT = 3
CALIBRATION_START_WINDOW_SECONDS = 600.0

# One-time WebSocket handshake tickets (POST /api/v1/auth/ws-ticket).
WS_TICKET_TTL_SECONDS = 30.0
WS_TICKET_MAX_OUTSTANDING = 10_000

# Kiosk HEARTBEAT voice-sensor telemetry (non-audio metadata only).
SENSOR_MODES = frozenset({"off", "ai", "ai-degraded", "fft-fallback"})
_FALLBACK_REASON_RE = re.compile(r"^[a-z0-9_.:-]{1,64}$")


@dataclass
class KioskLiveState:
    clinic_id: str | None = None
    zone_id: str | None = None
    audio_state: str = "unknown"
    fft_active: bool = False
    is_playing: bool | None = None
    sensor_mode: str | None = None
    fallback_reason: str | None = None


@dataclass(eq=False)
class CalibrationSession:
    """One in-flight room calibration (max 1 per zone). Lives only in memory."""

    session_id: str
    clinic_id: str
    zone_id: str
    device_id: str
    remote_ws: WebSocket
    mode: str  # "single" | "dual"
    expires_at: float  # time.monotonic() deadline
    stage: str = "awaiting_mic"  # last stage reported by the kiosk (or commanded by the server)
    probe_sent: bool = False  # Mode B: CALIBRATION_PLAY_PROBE already delivered for this leakage round
    owner_user_id: str = ""  # JWT `sub` of the phone that started the session
    phase: str = "measuring"  # "measuring" | "tuning"
    draft_hash: str | None = None  # SHA-256 of the server-validated draft (set on CALIBRATION_RESULT)
    measurement_hash: str | None = None  # SHA-256 of immutable measured fields (enforced on PUT)
    draft_profile: dict | None = None  # last server-validated draft (re-sent on CALIBRATION_RESUMED)
    started_at: float = 0.0  # time.monotonic() at start (measuring hard cap anchor)
    remote_disconnected_at: float | None = None  # Mode B / tuning grace: initiating phone dropped at this instant
    expire_reason: str = "expired"  # reason announced when the lease/grace deadline passes
    grace_task: "asyncio.Task | None" = None

    @property
    def in_remote_grace(self) -> bool:
        return self.remote_disconnected_at is not None


class ConnectionManager:
    """In-memory WebSocket broker coordinating waiting-room kiosks and clinic remote controllers."""

    def __init__(self) -> None:
        self.kiosk_sockets: dict[str, WebSocket] = {}
        self.kiosk_state: dict[str, KioskLiveState] = {}
        self.remote_sockets: dict[str, set[WebSocket]] = defaultdict(set)
        # zone_id -> active calibration session (at most one per zone).
        self.calibration_sessions: dict[str, CalibrationSession] = {}
        # ticket -> (user_id, clinic_id, monotonic expiry)
        self.ws_tickets: dict[str, tuple[str, str, float]] = {}
        self.calibration_start_limiter = InMemoryRateLimiter()
        self._apply_default_config()

    def _apply_default_config(self) -> None:
        # Instance-level knobs so tests can shrink them without touching module constants.
        self.remote_grace_seconds = CALIBRATION_REMOTE_GRACE_SECONDS
        self.calibration_start_limit = CALIBRATION_START_LIMIT
        self.calibration_start_window = CALIBRATION_START_WINDOW_SECONDS

    def reset(self) -> None:
        self.kiosk_sockets.clear()
        self.kiosk_state.clear()
        self.remote_sockets.clear()
        # Grace timers are not cancelled here (reset may run outside the event loop's thread); a
        # stray timer just sweeps an empty registry.
        self.calibration_sessions.clear()
        self.ws_tickets.clear()
        self.calibration_start_limiter.reset()
        self._apply_default_config()

    @staticmethod
    async def _safe_close(ws: WebSocket, code: int, reason: str = "") -> None:
        try:
            await ws.close(code=code, reason=reason)
        except Exception:  # socket already gone
            pass

    # ── Kiosks ────────────────────────────────────────────────────────────

    async def connect_kiosk(
        self,
        device_id: str,
        websocket: WebSocket,
        clinic_id: str | None = None,
        zone_id: str | None = None,
    ) -> None:
        await websocket.accept()
        previous = self.kiosk_sockets.get(device_id)
        self.kiosk_sockets[device_id] = websocket
        self.kiosk_state[device_id] = KioskLiveState(clinic_id=clinic_id, zone_id=zone_id)
        if previous is not None and previous is not websocket:
            # Same device reconnected (e.g. tab reload / flaky Wi-Fi): drop the stale socket.
            await self._safe_close(previous, WS_CLOSE_REPLACED, "replaced by newer connection")

    def disconnect_kiosk(self, device_id: str, websocket: WebSocket) -> KioskLiveState | None:
        """Unregister if `websocket` is still the device's current socket. Returns its last live state."""
        if self.kiosk_sockets.get(device_id) is websocket:
            self.kiosk_sockets.pop(device_id, None)
            return self.kiosk_state.pop(device_id, None)
        return None

    def is_kiosk_online(self, device_id: str | None) -> bool:
        return bool(device_id and device_id in self.kiosk_sockets)

    def bind_kiosk(self, device_id: str, clinic_id: str | None, zone_id: str | None) -> None:
        state = self.kiosk_state.get(device_id)
        if state is not None:
            state.clinic_id = clinic_id
            state.zone_id = zone_id

    def update_kiosk_live(
        self,
        device_id: str,
        audio_state: str | None = None,
        fft_active: bool | None = None,
        is_playing: bool | None = None,
        sensor_mode: str | None = None,
        fallback_reason: str | None = None,
    ) -> KioskLiveState | None:
        state = self.kiosk_state.get(device_id)
        if state is None:
            return None
        if isinstance(audio_state, str) and audio_state in AUDIO_STATES:
            state.audio_state = audio_state
        if fft_active is not None:
            state.fft_active = bool(fft_active)
        if is_playing is not None:
            state.is_playing = bool(is_playing)
        if isinstance(sensor_mode, str) and sensor_mode in SENSOR_MODES:
            state.sensor_mode = sensor_mode
            # The reason always describes the *current* mode; a healthy report clears it.
            state.fallback_reason = (
                fallback_reason
                if isinstance(fallback_reason, str) and _FALLBACK_REASON_RE.fullmatch(fallback_reason)
                else None
            )
        return state

    def kiosk_live(self, device_id: str | None) -> KioskLiveState | None:
        if not device_id or device_id not in self.kiosk_sockets:
            return None
        return self.kiosk_state.get(device_id)

    def device_status_message(
        self,
        zone_id: str,
        device_id: str | None,
        paired: bool,
        online: bool,
        is_playing: bool | None = None,
    ) -> dict:
        live = self.kiosk_live(device_id) if online else None
        msg: dict = {
            "type": "DEVICE_STATUS",
            "zone_id": zone_id,
            "online": online,
            "paired": paired,
            "audio_state": live.audio_state if live else "unknown",
            "fft_active": bool(live.fft_active) if live else False,
        }
        if is_playing is not None:
            msg["is_playing"] = bool(is_playing)
        if live is not None and live.sensor_mode is not None:
            # Optional V-M1 telemetry: only present once a kiosk has reported it.
            msg["sensor_mode"] = live.sensor_mode
            msg["fallback_reason"] = live.fallback_reason
        return msg

    async def send_to_kiosk(self, device_id: str, payload: dict) -> bool:
        ws = self.kiosk_sockets.get(device_id)
        if not ws:
            return False
        try:
            await ws.send_json(payload)
            return True
        except Exception:
            if self.kiosk_sockets.get(device_id) is ws:
                self.kiosk_sockets.pop(device_id, None)
                self.kiosk_state.pop(device_id, None)
                # The kiosk's own disconnect handler won't see this socket as current any more,
                # so end its calibrations here; only remotes can still be told.
                for session in self.cancel_calibrations_for_device(device_id):
                    await self.announce_calibration_cancelled(session, "kiosk_offline", notify_kiosk=False)
            return False

    async def close_kiosk(self, device_id: str, code: int = WS_CLOSE_UNPAIRED, reason: str = "") -> None:
        ws = self.kiosk_sockets.pop(device_id, None)
        self.kiosk_state.pop(device_id, None)
        if ws is not None:
            await self._safe_close(ws, code, reason)

    # ── Remotes ───────────────────────────────────────────────────────────

    async def connect_remote(self, clinic_id: str, websocket: WebSocket) -> None:
        await websocket.accept()
        self.remote_sockets[clinic_id].add(websocket)

    def disconnect_remote(self, clinic_id: str, websocket: WebSocket) -> None:
        sockets = self.remote_sockets.get(clinic_id)
        if sockets:
            sockets.discard(websocket)
            if not sockets:
                self.remote_sockets.pop(clinic_id, None)

    async def broadcast_to_remotes(self, clinic_id: str, payload: dict) -> None:
        dead: list[WebSocket] = []
        for ws in list(self.remote_sockets.get(clinic_id, set())):
            try:
                await ws.send_json(payload)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.disconnect_remote(clinic_id, ws)

    # ── One-time WS tickets ───────────────────────────────────────────────

    def issue_ws_ticket(self, user_id: str, clinic_id: str, ttl: float = WS_TICKET_TTL_SECONDS) -> str:
        now = time.monotonic()
        if len(self.ws_tickets) >= WS_TICKET_MAX_OUTSTANDING:
            for key in [k for k, v in self.ws_tickets.items() if v[2] <= now]:
                self.ws_tickets.pop(key, None)
            while len(self.ws_tickets) >= WS_TICKET_MAX_OUTSTANDING:  # still full: drop the oldest
                self.ws_tickets.pop(next(iter(self.ws_tickets)))
        ticket = secrets.token_urlsafe(32)
        self.ws_tickets[ticket] = (user_id, clinic_id, now + ttl)
        return ticket

    def consume_ws_ticket(self, ticket: str | None, now: float | None = None) -> tuple[str, str] | None:
        """Redeem a ticket exactly once. Returns `(user_id, clinic_id)` or None (unknown/used/expired)."""
        if not isinstance(ticket, str) or not ticket:
            return None
        entry = self.ws_tickets.pop(ticket, None)
        if entry is None:
            return None
        now = time.monotonic() if now is None else now
        if entry[2] <= now:
            return None
        return entry[0], entry[1]

    # ── Room calibration sessions ─────────────────────────────────────────

    def _deadline(self, session: CalibrationSession, now: float, ttl: float | None = None) -> float:
        if session.phase == "tuning":
            deadline = now + (CALIBRATION_TUNING_TTL_SECONDS if ttl is None else ttl)
        else:
            idle = CALIBRATION_TTL_SECONDS if ttl is None else ttl
            deadline = min(now + idle, session.started_at + CALIBRATION_MEASURING_TTL_SECONDS)
        if session.remote_disconnected_at is not None:
            deadline = min(deadline, session.remote_disconnected_at + self.remote_grace_seconds)
        return deadline

    @staticmethod
    def _cancel_grace_task(session: CalibrationSession) -> None:
        task, session.grace_task = session.grace_task, None
        if task is None or task.done():
            return
        try:
            if task is asyncio.current_task():
                return  # the grace timer itself is sweeping this session
        except RuntimeError:  # no running loop in this thread
            pass
        try:
            task.cancel()
        except RuntimeError:  # loop already closed
            pass

    def allow_calibration_start(self, zone_id: str, now: float | None = None) -> tuple[bool, float]:
        """Per-zone sliding-window limit on started calibrations. Returns (allowed, retry_after)."""
        return self.calibration_start_limiter.hit(
            f"cal-start:{zone_id}", self.calibration_start_limit, self.calibration_start_window, now
        )

    def prune_expired_calibrations(self, now: float | None = None) -> list[CalibrationSession]:
        """Lazily drop sessions whose monotonic TTL elapsed. Returns the removed sessions."""
        now = time.monotonic() if now is None else now
        expired = [s for s in self.calibration_sessions.values() if s.expires_at <= now]
        for session in expired:
            self.calibration_sessions.pop(session.zone_id, None)
            self._cancel_grace_task(session)
        return expired

    async def sweep_expired_calibrations(self, now: float | None = None) -> list[CalibrationSession]:
        """Prune expired sessions and announce them (kiosk releases its mic, remotes update UI)."""
        expired = self.prune_expired_calibrations(now)
        for session in expired:
            await self.announce_calibration_cancelled(session, reason=session.expire_reason)
        return expired

    def start_calibration(
        self,
        clinic_id: str,
        zone_id: str,
        device_id: str,
        remote_ws: WebSocket,
        mode: str,
        ttl: float = CALIBRATION_TTL_SECONDS,
        owner_user_id: str = "",
    ) -> tuple[CalibrationSession, CalibrationSession | None]:
        """Create a fresh session for `zone_id`, returning `(new, superseded_or_None)`."""
        self.prune_expired_calibrations()
        previous = self.calibration_sessions.pop(zone_id, None)
        if previous is not None:
            self._cancel_grace_task(previous)
        now = time.monotonic()
        session = CalibrationSession(
            session_id=secrets.token_urlsafe(24),
            clinic_id=clinic_id,
            zone_id=zone_id,
            device_id=device_id,
            remote_ws=remote_ws,
            mode=mode,
            expires_at=now + min(ttl, CALIBRATION_MEASURING_TTL_SECONDS),
            owner_user_id=owner_user_id,
            started_at=now,
        )
        self.calibration_sessions[zone_id] = session
        return session, previous

    def get_calibration(
        self, zone_id: str | None, session_id: str | None = None, now: float | None = None
    ) -> CalibrationSession | None:
        self.prune_expired_calibrations(now)
        if not zone_id:
            return None
        session = self.calibration_sessions.get(zone_id)
        if session is None:
            return None
        if session_id is not None and not secrets.compare_digest(
            str(session_id).encode("utf-8"), session.session_id.encode("utf-8")
        ):
            return None
        return session

    def touch_calibration(self, zone_id: str, session_id: str, ttl: float | None = None) -> bool:
        """Slide the lease: idle TTL capped at 180 s from start (measuring) or 600 s (tuning)."""
        session = self.get_calibration(zone_id, session_id)
        if session is None:
            return False
        session.expires_at = self._deadline(session, time.monotonic(), ttl)
        return True

    def enter_tuning(
        self,
        session: CalibrationSession,
        draft_hash: str,
        measurement_hash: str | None = None,
        draft_profile: dict | None = None,
    ) -> None:
        """Validated CALIBRATION_RESULT: measurement lease ends, the draft lives on for A/B tuning."""
        session.phase = "tuning"
        session.draft_hash = draft_hash
        session.measurement_hash = measurement_hash
        session.draft_profile = draft_profile
        session.expires_at = self._deadline(session, time.monotonic())

    def begin_remote_grace(self, session: CalibrationSession, now: float | None = None) -> None:
        now = time.monotonic() if now is None else now
        session.remote_disconnected_at = now
        session.expire_reason = "remote_disconnected"
        session.expires_at = min(session.expires_at, now + self.remote_grace_seconds)

    def adopt_remote(self, session: CalibrationSession, remote_ws: WebSocket) -> None:
        """Hand the session to the owner's reconnected phone (within the grace window)."""
        self._cancel_grace_task(session)
        session.remote_ws = remote_ws
        session.remote_disconnected_at = None
        session.expire_reason = "expired"
        session.expires_at = self._deadline(session, time.monotonic())

    def cancel_calibration(self, zone_id: str, session_id: str | None = None) -> CalibrationSession | None:
        session = self.calibration_sessions.get(zone_id)
        if session is None:
            return None
        if session_id is not None and session.session_id != session_id:
            return None
        self._cancel_grace_task(session)
        return self.calibration_sessions.pop(zone_id, None)

    def cancel_calibrations_for_device(self, device_id: str) -> list[CalibrationSession]:
        removed = [s for s in self.calibration_sessions.values() if s.device_id == device_id]
        for session in removed:
            self.calibration_sessions.pop(session.zone_id, None)
            self._cancel_grace_task(session)
        return removed

    def cancel_calibrations_for_remote(self, remote_ws: WebSocket) -> list[CalibrationSession]:
        removed = [s for s in self.calibration_sessions.values() if s.remote_ws is remote_ws]
        for session in removed:
            self.calibration_sessions.pop(session.zone_id, None)
            self._cancel_grace_task(session)
        return removed

    def detach_remote(
        self, remote_ws: WebSocket, now: float | None = None
    ) -> tuple[list[CalibrationSession], list[CalibrationSession]]:
        """Initiating phone disconnected. Returns `(cancelled_now, in_grace)`.

        Mode B sessions waiting for / running the leakage round — and any session already in the
        mic-off A/B tuning phase — get a short grace window so the owner can reconnect (e.g.
        walking into the counseling room or brief screen lock); everything else ends at once.
        """
        owned = [s for s in self.calibration_sessions.values() if s.remote_ws is remote_ws]
        cancelled: list[CalibrationSession] = []
        graced: list[CalibrationSession] = []
        for session in owned:
            allow_grace = session.phase == "tuning" or (
                session.mode == "dual" and session.stage in CALIBRATION_GRACE_STAGES
            )
            if allow_grace and not session.in_remote_grace:
                self.begin_remote_grace(session, now)
                graced.append(session)
            else:
                self.calibration_sessions.pop(session.zone_id, None)
                self._cancel_grace_task(session)
                cancelled.append(session)
        return cancelled, graced

    async def announce_calibration_cancelled(
        self,
        session: CalibrationSession,
        reason: str,
        notify_kiosk: bool = True,
        notify_remotes: bool = True,
    ) -> None:
        """Tell the kiosk to stop measuring (release the mic) and remotes that the session ended."""
        if notify_kiosk:
            await self.send_to_kiosk(
                session.device_id,
                {
                    "type": "CALIBRATION_ABORT",
                    "zone_id": session.zone_id,
                    "session_id": session.session_id,
                    "reason": reason,
                },
            )
        if notify_remotes:
            await self.broadcast_to_remotes(
                session.clinic_id,
                {
                    "type": "CALIBRATION_CANCELLED",
                    "zone_id": session.zone_id,
                    "session_id": session.session_id,
                    "reason": reason,
                },
            )

    async def abort_zone_calibration(
        self,
        zone_id: str,
        reason: str,
        notify_kiosk: bool = True,
        notify_remotes: bool = True,
    ) -> CalibrationSession | None:
        session = self.cancel_calibration(zone_id)
        if session is not None:
            await self.announce_calibration_cancelled(session, reason, notify_kiosk, notify_remotes)
        return session

    # ── Domain events ─────────────────────────────────────────────────────

    async def notify_pairing_completed(
        self,
        device_id: str,
        clinic_id: str,
        zone_payload: dict,
        clinic_payload: dict,
        schedules_payload: list[dict],
    ) -> None:
        self.bind_kiosk(device_id, clinic_id, zone_payload["id"])
        await self.send_to_kiosk(
            device_id,
            {
                "type": "PAIRING_COMPLETED",
                "zone": zone_payload,
                "clinic": clinic_payload,
                "schedules": schedules_payload,
            },
        )
        await self.broadcast_to_remotes(
            clinic_id,
            self.device_status_message(
                zone_id=zone_payload["id"],
                device_id=device_id,
                paired=True,
                online=self.is_kiosk_online(device_id),
                is_playing=zone_payload["is_playing"],
            ),
        )

    async def broadcast_zone_state(
        self,
        clinic_id: str,
        device_id: str | None,
        zone_payload: dict,
        clinic_payload: dict,
        schedules_payload: list[dict],
    ) -> None:
        state_msg = {
            "type": "STATE_SYNC",
            "zone": zone_payload,
            "clinic": clinic_payload,
            "schedules": schedules_payload,
        }
        if device_id:
            await self.send_to_kiosk(device_id, state_msg)
        await self.broadcast_to_remotes(clinic_id, state_msg)

    async def notify_unpaired(self, device_id: str, clinic_id: str, zone_id: str) -> None:
        """Tell the kiosk it was revoked, then forcibly disconnect it so it stops showing online."""
        await self.send_to_kiosk(device_id, {"type": "UNPAIRED"})
        await self.close_kiosk(device_id, WS_CLOSE_UNPAIRED, "device unpaired")
        await self.broadcast_to_remotes(
            clinic_id,
            {
                "type": "DEVICE_STATUS",
                "zone_id": zone_id,
                "paired": False,
                "online": False,
                "is_playing": False,
                "audio_state": "unknown",
                "fft_active": False,
            },
        )
        # The kiosk socket is already closed, so only remotes are told the session ended.
        await self.abort_zone_calibration(zone_id, reason="unpaired", notify_kiosk=False)


ws_manager = ConnectionManager()
