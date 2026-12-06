from collections import defaultdict
from fastapi import WebSocket


class ConnectionManager:
    """In-memory WebSocket broker coordinating waiting-room kiosks and clinic remote controllers."""

    def __init__(self) -> None:
        self.kiosk_sockets: dict[str, WebSocket] = {}
        self.remote_sockets: dict[str, set[WebSocket]] = defaultdict(set)

    async def connect_kiosk(self, device_id: str, websocket: WebSocket) -> None:
        await websocket.accept()
        self.kiosk_sockets[device_id] = websocket

    def disconnect_kiosk(self, device_id: str, websocket: WebSocket) -> None:
        if self.kiosk_sockets.get(device_id) is websocket:
            self.kiosk_sockets.pop(device_id, None)

    def is_kiosk_online(self, device_id: str | None) -> bool:
        return bool(device_id and device_id in self.kiosk_sockets)

    async def connect_remote(self, clinic_id: str, websocket: WebSocket) -> None:
        await websocket.accept()
        self.remote_sockets[clinic_id].add(websocket)

    def disconnect_remote(self, clinic_id: str, websocket: WebSocket) -> None:
        sockets = self.remote_sockets.get(clinic_id)
        if sockets:
            sockets.discard(websocket)
            if not sockets:
                self.remote_sockets.pop(clinic_id, None)

    async def send_to_kiosk(self, device_id: str, payload: dict) -> bool:
        ws = self.kiosk_sockets.get(device_id)
        if not ws:
            return False
        try:
            await ws.send_json(payload)
            return True
        except Exception:
            self.kiosk_sockets.pop(device_id, None)
            return False

    async def broadcast_to_remotes(self, clinic_id: str, payload: dict) -> None:
        dead: list[WebSocket] = []
        for ws in list(self.remote_sockets.get(clinic_id, set())):
            try:
                await ws.send_json(payload)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.disconnect_remote(clinic_id, ws)

    async def notify_pairing_completed(
        self,
        device_id: str,
        clinic_id: str,
        zone_payload: dict,
        clinic_payload: dict,
        schedules_payload: list[dict],
    ) -> None:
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
            {
                "type": "DEVICE_STATUS",
                "zone_id": zone_payload["id"],
                "paired": True,
                "online": self.is_kiosk_online(device_id),
                "is_playing": zone_payload["is_playing"],
            },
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
        await self.send_to_kiosk(device_id, {"type": "UNPAIRED"})
        await self.broadcast_to_remotes(
            clinic_id,
            {
                "type": "DEVICE_STATUS",
                "zone_id": zone_id,
                "paired": False,
                "online": False,
                "is_playing": False,
            },
        )


ws_manager = ConnectionManager()
