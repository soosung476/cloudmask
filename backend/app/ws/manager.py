import logging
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


@dataclass
class KioskLiveState:
    clinic_id: str | None = None
    zone_id: str | None = None
    audio_state: str = "unknown"
    fft_active: bool = False
    is_playing: bool | None = None


class ConnectionManager:
    """In-memory WebSocket broker coordinating waiting-room kiosks and clinic remote controllers."""

    def __init__(self) -> None:
        self.kiosk_sockets: dict[str, WebSocket] = {}
        self.kiosk_state: dict[str, KioskLiveState] = {}
        self.remote_sockets: dict[str, set[WebSocket]] = defaultdict(set)

    def reset(self) -> None:
        self.kiosk_sockets.clear()
        self.kiosk_state.clear()
        self.remote_sockets.clear()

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


ws_manager = ConnectionManager()
