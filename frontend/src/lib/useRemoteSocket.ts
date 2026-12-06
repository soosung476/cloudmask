"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getWsBaseUrl } from "./api";
import { backoffDelay, WS_CLOSE_UNAUTHORIZED } from "./useKioskSocket";
import type {
  CommandUpdateZoneMessage,
  DeviceStatusMessage,
  RemoteServerMessage,
  Zone,
  ZonePatch,
} from "./types";

export const COMMAND_TIMEOUT_MS = 8000;

/** Rejection reason for a command that the server explicitly refused (COMMAND_ERROR). */
export class RemoteCommandError extends Error {
  code?: string;
  zoneId?: string;
  constructor(detail: string, code?: string, zoneId?: string) {
    super(detail);
    this.name = "RemoteCommandError";
    this.code = code;
    this.zoneId = zoneId;
  }
}

/** Rejection reason when the socket could not deliver/confirm the command (caller may retry via REST). */
export class RemoteTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteTransportError";
  }
}

interface PendingCommand {
  zoneId: string;
  resolve: (zone: Zone) => void;
  reject: (err: Error) => void;
  timer: number;
}

interface UseRemoteSocketOptions {
  /** Admin access token; `null` disables the socket. A new token reconnects immediately. */
  token: string | null;
  /** A zone snapshot pushed by the server (STATE_SYNC broadcast or another admin's change). */
  onZoneSync: (zone: Zone) => void;
  onDeviceStatus: (msg: DeviceStatusMessage) => void;
  /** Uncorrelated COMMAND_ERROR (no matching request_id). */
  onCommandError?: (err: RemoteCommandError) => void;
  /** Socket rejected with 4401: caller should refresh the access token (which re-runs the hook). */
  onUnauthorized: () => void;
}

function newRequestId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Admin remote-control WebSocket with exponential-backoff reconnect and request_id correlation:
 * `sendZoneCommand()` resolves with the server-confirmed zone on COMMAND_ACK and rejects with
 * RemoteCommandError on COMMAND_ERROR (caller rolls back), or RemoteTransportError on
 * timeout/disconnect (caller may fall back to REST).
 */
export function useRemoteSocket({
  token,
  onZoneSync,
  onDeviceStatus,
  onCommandError,
  onUnauthorized,
}: UseRemoteSocketOptions) {
  const [connection, setConnection] = useState<{ token: string | null; open: boolean }>({
    token: null,
    open: false,
  });
  const wsRef = useRef<WebSocket | null>(null);
  const pendingRef = useRef(new Map<string, PendingCommand>());
  const handlersRef = useRef({ onZoneSync, onDeviceStatus, onCommandError, onUnauthorized });

  useEffect(() => {
    handlersRef.current = { onZoneSync, onDeviceStatus, onCommandError, onUnauthorized };
  });

  useEffect(() => {
    if (!token) return;
    const pending = pendingRef.current;

    let disposed = false;
    let stopped = false;
    let attempt = 0;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | null = null;

    const failAllPending = (reason: string) => {
      for (const [id, p] of pending) {
        window.clearTimeout(p.timer);
        p.reject(new RemoteTransportError(reason));
        pending.delete(id);
      }
    };

    const scheduleReconnect = () => {
      if (disposed || stopped || reconnectTimer !== null) return;
      const delay = backoffDelay(attempt);
      attempt += 1;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay);
    };

    const handleMessage = (msg: RemoteServerMessage) => {
      const h = handlersRef.current;
      switch (msg.type) {
        case "COMMAND_ACK": {
          const p = msg.request_id ? pending.get(msg.request_id) : undefined;
          if (p && msg.request_id) {
            window.clearTimeout(p.timer);
            pending.delete(msg.request_id);
            p.resolve(msg.zone);
          } else if (msg.zone) {
            h.onZoneSync(msg.zone);
          }
          break;
        }
        case "COMMAND_ERROR": {
          const err = new RemoteCommandError(msg.detail || "명령을 처리하지 못했습니다.", msg.code, msg.zone_id);
          const p = msg.request_id ? pending.get(msg.request_id) : undefined;
          if (p && msg.request_id) {
            window.clearTimeout(p.timer);
            pending.delete(msg.request_id);
            p.reject(err);
          } else {
            h.onCommandError?.(err);
          }
          break;
        }
        case "DEVICE_STATUS":
          h.onDeviceStatus(msg);
          break;
        case "STATE_SYNC":
        case "PAIRING_COMPLETED":
          if (msg.zone) h.onZoneSync(msg.zone);
          break;
        default:
          break;
      }
    };

    function connect() {
      if (disposed || stopped) return;
      let ws: WebSocket;
      try {
        ws = new WebSocket(`${getWsBaseUrl()}/ws/remote?token=${encodeURIComponent(token as string)}`);
      } catch {
        scheduleReconnect();
        return;
      }
      socket = ws;
      wsRef.current = ws;

      ws.onopen = () => {
        if (disposed || socket !== ws) return;
        attempt = 0;
        setConnection({ token, open: true });
      };
      ws.onmessage = (event) => {
        if (disposed || socket !== ws) return;
        try {
          handleMessage(JSON.parse(String(event.data)) as RemoteServerMessage);
        } catch {
          // malformed frame
        }
      };
      ws.onerror = () => {
        // onclose follows
      };
      ws.onclose = (ev) => {
        if (socket !== ws) return;
        socket = null;
        if (wsRef.current === ws) wsRef.current = null;
        failAllPending("실시간 연결이 끊어졌습니다.");
        if (disposed) return;
        setConnection({ token, open: false });
        if (ev.code === WS_CLOSE_UNAUTHORIZED) {
          stopped = true;
          handlersRef.current.onUnauthorized();
          return;
        }
        scheduleReconnect();
      };
    }

    const onOnline = () => {
      if (disposed || stopped || socket) return;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      attempt = 0;
      connect();
    };

    connect();
    window.addEventListener("online", onOnline);

    return () => {
      disposed = true;
      window.removeEventListener("online", onOnline);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      failAllPending("연결이 종료되었습니다.");
      const ws = socket;
      socket = null;
      if (wsRef.current === ws) wsRef.current = null;
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          ws.close(1000, "unmount");
        } catch {
          // ignore
        }
      }
    };
  }, [token]);

  const sendZoneCommand = useCallback((zoneId: string, patch: ZonePatch): Promise<Zone> => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new RemoteTransportError("실시간 연결이 없습니다."));
    }
    const requestId = newRequestId();
    const pending = pendingRef.current;
    return new Promise<Zone>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        pending.delete(requestId);
        reject(new RemoteTransportError("서버 응답 시간이 초과되었습니다."));
      }, COMMAND_TIMEOUT_MS);
      pending.set(requestId, { zoneId, resolve, reject, timer });
      try {
        ws.send(
          JSON.stringify({
            type: "COMMAND_UPDATE_ZONE",
            zone_id: zoneId,
            patch,
            request_id: requestId,
          } satisfies CommandUpdateZoneMessage)
        );
      } catch {
        window.clearTimeout(timer);
        pending.delete(requestId);
        reject(new RemoteTransportError("명령을 전송하지 못했습니다."));
      }
    });
  }, []);

  const connected = Boolean(token) && connection.token === token && connection.open;
  return { connected, sendZoneCommand };
}
