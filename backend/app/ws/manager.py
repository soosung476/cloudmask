import logging
import secrets
import time
from collections import defaultdict
from dataclasses import dataclass

from fastapi import WebSocket

logger = logging.getLogger("cloudmask.ws")

AUDIO_STATES = {"running", "locked", "suspended"}

# Application close codes. Revoked/unpaired kiosks get 4401 too: the kiosk client treats
# 4401 as "token revoked → re-register", which is exactly what an unpaired kiosk must do.
WS_CLOSE_UNAUTHORIZED = 4401
WS_CLOSE_UNPAIRED = WS_CLOSE_UNAUTHORIZED
WS_CLOSE_REPLACED = 4409

# Room Calibration AI (docs/ROOM_CALIBRATION_AI_DESIGN.md §6.5): sliding idle TTL per session.
CALIBRATION_TTL_SECONDS = 120.0


@dataclass
class KioskLiveState:
    clinic_id: str | None = None
    zone_id: str | None = None
    audio_state: str = "unknown"
    fft_active: bool = False
    is_playing: bool | None = None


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


class ConnectionManager:
    """In-memory WebSocket broker coordinating waiting-room kiosks and clinic remote controllers."""

    def __init__(self) -> None:
        self.kiosk_sockets: dict[str, WebSocket] = {}
        self.kiosk_state: dict[str, KioskLiveState] = {}
        self.remote_sockets: dict[str, set[WebSocket]] = defaultdict(set)
        # zone_id -> active calibration session (at most one per zone).
        self.calibration_sessions: dict[str, CalibrationSession] = {}

    def reset(self) -> None:
        self.kiosk_sockets.clear()
        self.kiosk_state.clear()
        self.remote_sockets.clear()
        self.calibration_sessions.clear()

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
    ) -> KioskLiveState | None:
        state = self.kiosk_state.get(device_id)
        if state is None:
            return None
        if audio_state in AUDIO_STATES:
            state.audio_state = audio_state
        if fft_active is not None:
            state.fft_active = bool(fft_active)
        if is_playing is not None:
            state.is_playing = bool(is_playing)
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

    # ── Room calibration sessions ─────────────────────────────────────────

    def prune_expired_calibrations(self, now: float | None = None) -> list[CalibrationSession]:
        """Lazily drop sessions whose monotonic TTL elapsed. Returns the removed sessions."""
        now = time.monotonic() if now is None else now
        expired = [s for s in self.calibration_sessions.values() if s.expires_at <= now]
        for session in expired:
            self.calibration_sessions.pop(session.zone_id, None)
        return expired

    async def sweep_expired_calibrations(self, now: float | None = None) -> list[CalibrationSession]:
        """Prune expired sessions and announce them (kiosk releases its mic, remotes update UI)."""
        expired = self.prune_expired_calibrations(now)
        for session in expired:
            await self.announce_calibration_cancelled(session, reason="expired")
        return expired

    def start_calibration(
        self,
        clinic_id: str,
        zone_id: str,
        device_id: str,
        remote_ws: WebSocket,
        mode: str,
        ttl: float = CALIBRATION_TTL_SECONDS,
    ) -> tuple[CalibrationSession, CalibrationSession | None]:
        """Create a fresh session for `zone_id`, returning `(new, superseded_or_None)`."""
        self.prune_expired_calibrations()
        previous = self.calibration_sessions.pop(zone_id, None)
        session = CalibrationSession(
            session_id=secrets.token_urlsafe(24),
            clinic_id=clinic_id,
            zone_id=zone_id,
            device_id=device_id,
            remote_ws=remote_ws,
            mode=mode,
            expires_at=time.monotonic() + ttl,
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
        if session_id is not None and not secrets.compare_digest(str(session_id), session.session_id):
            return None
        return session

    def touch_calibration(self, zone_id: str, session_id: str, ttl: float = CALIBRATION_TTL_SECONDS) -> bool:
        session = self.get_calibration(zone_id, session_id)
        if session is None:
            return False
        session.expires_at = time.monotonic() + ttl
        return True

    def cancel_calibration(self, zone_id: str, session_id: str | None = None) -> CalibrationSession | None:
        session = self.calibration_sessions.get(zone_id)
        if session is None:
            return None
        if session_id is not None and session.session_id != session_id:
            return None
        return self.calibration_sessions.pop(zone_id, None)

    def cancel_calibrations_for_device(self, device_id: str) -> list[CalibrationSession]:
        removed = [s for s in self.calibration_sessions.values() if s.device_id == device_id]
        for session in removed:
            self.calibration_sessions.pop(session.zone_id, None)
        return removed

    def cancel_calibrations_for_remote(self, remote_ws: WebSocket) -> list[CalibrationSession]:
        removed = [s for s in self.calibration_sessions.values() if s.remote_ws is remote_ws]
        for session in removed:
            self.calibration_sessions.pop(session.zone_id, None)
        return removed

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
