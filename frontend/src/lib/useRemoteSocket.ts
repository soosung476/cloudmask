"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, getWsBaseUrl, issueWsTicket } from "./api";
import { backoffDelay, WS_CLOSE_UNAUTHORIZED } from "./useKioskSocket";
import type {
  CalibrationMode,
  CalibrationStartCommand,
  CalibrationStartedMessage,
  CommandUpdateZoneMessage,
  DeviceStatusMessage,
  RemoteCalibrationCommand,
  RemoteCalibrationServerMessage,
  RemoteServerMessage,
  Zone,
  ZonePatch,
} from "./types";

export const COMMAND_TIMEOUT_MS = 8000;

/**
 * COMMAND_ERROR codes produced by the Room Calibration relay (backend/app/main.py). An
 * *uncorrelated* error with one of these codes belongs to a calibration flow, never to a zone
 * patch, so it must not reach the zone "rolled back" handler.
 */
export const CALIBRATION_ERROR_CODES: ReadonlySet<string> = new Set([
  "session_not_found",
  "invalid_session_id",
  "invalid_mode",
  "invalid_stage",
  "kiosk_offline",
  "superseded",
  "plan_forbidden",
  "validation_error",
  "message_too_large",
  "not_session_owner",
  "rate_limited",
]);

/** Rejection reason for a command that the server explicitly refused (COMMAND_ERROR). */
export class RemoteCommandError extends Error {
  code?: string;
  zoneId?: string;
  /** Calibration session the error refers to, when the server echoed one (stale-error filtering). */
  sessionId?: string | null;
  constructor(detail: string, code?: string, zoneId?: string, sessionId?: string | null) {
    super(detail);
    this.name = "RemoteCommandError";
    this.code = code;
    this.zoneId = zoneId;
    this.sessionId = sessionId ?? null;
  }
}

/** Rejection reason when the socket could not deliver/confirm the command (caller may retry via REST). */
export class RemoteTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteTransportError";
  }
}

/** An in-flight request awaiting its `request_id`-correlated server reply. */
type PendingCommand = {
  zoneId: string;
  reject: (err: Error) => void;
  timer: number;
} & (
  | { kind: "zone"; resolve: (zone: Zone) => void }
  | { kind: "calibration_start"; resolve: (msg: CalibrationStartedMessage) => void }
);

interface UseRemoteSocketOptions {
  /** Admin access token; `null` disables the socket. A new token reconnects immediately. */
  token: string | null;
  /** A zone snapshot pushed by the server (STATE_SYNC broadcast or another admin's change). */
  onZoneSync: (zone: Zone) => void;
  onDeviceStatus: (msg: DeviceStatusMessage) => void;
  /**
   * Uncorrelated COMMAND_ERROR (no matching request_id). Calibration-specific codes are routed to
   * `onCalibrationError` instead when that handler is provided.
   */
  onCommandError?: (err: RemoteCommandError) => void;
  /**
   * Every Room Calibration server message: CALIBRATION_STARTED (also resolves `startCalibration`),
   * CALIBRATION_STATUS, CALIBRATION_PLAY_PROBE, CALIBRATION_PLAY_REFERENCE (owner only),
   * CALIBRATION_RESULT, CALIBRATION_CANCELLED and CALIBRATION_RESUMED.
   * Broadcasts reach every admin socket of the clinic, so callers must filter by `session_id`.
   */
  onCalibrationMessage?: (msg: RemoteCalibrationServerMessage) => void;
  /**
   * Uncorrelated COMMAND_ERROR carrying a calibration code (see `CALIBRATION_ERROR_CODES`), e.g. a
   * rejected CALIBRATION_LEAKAGE_READY / PREVIEW. Falls back to `onCommandError` when not set.
   */
  onCalibrationError?: (err: RemoteCommandError) => void;
  /** Socket rejected with 4401: caller should refresh the access token (which re-runs the hook). */
  onUnauthorized: () => void;
  /**
   * C-C5: cap reconnect backoff at `FAST_RECONNECT_MAX_MS` (e.g. while a calibration session is
   * active, so Mode B's 15 s owner grace window is not eaten by exponential backoff). Read through
   * a ref — toggling it never tears down an open socket.
   */
  fastReconnect?: boolean;
}

/** Upper bound on the reconnect delay while `fastReconnect` is on. */
export const FAST_RECONNECT_MAX_MS = 1500;
/** Upper bound honoured for a ws-ticket 429 `Retry-After`. */
const MAX_RETRY_AFTER_SEC = 60;

function newRequestId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Admin remote-control WebSocket with exponential-backoff reconnect and request_id correlation:
 * `sendZoneCommand()` resolves with the server-confirmed zone on COMMAND_ACK and rejects with
 * RemoteCommandError on COMMAND_ERROR (caller rolls back), or RemoteTransportError on
 * timeout/disconnect (caller may fall back to REST).
 *
 * Room Calibration rides the same socket: `startCalibration()` is correlated the same way
 * (CALIBRATION_STARTED / COMMAND_ERROR by `request_id`), the follow-up commands are fire-and-forget
 * via `sendCalibrationCommand()`, and all session broadcasts arrive through `onCalibrationMessage`.
 */
export function useRemoteSocket({
  token,
  onZoneSync,
  onDeviceStatus,
  onCommandError,
  onCalibrationMessage,
  onCalibrationError,
  onUnauthorized,
  fastReconnect = false,
}: UseRemoteSocketOptions) {
  const [connection, setConnection] = useState<{ token: string | null; open: boolean }>({
    token: null,
    open: false,
  });
  const wsRef = useRef<WebSocket | null>(null);
  const fastReconnectRef = useRef(fastReconnect);
  useEffect(() => {
    fastReconnectRef.current = fastReconnect;
  }, [fastReconnect]);
  const pendingRef = useRef(new Map<string, PendingCommand>());
  /** Offline CALIBRATION_ABORT commands survive CalibrationWizard unmount and flush on reconnect. */
  const pendingAbortsRef = useRef<RemoteCalibrationCommand[]>([]);
  const handlersRef = useRef({
    onZoneSync,
    onDeviceStatus,
    onCommandError,
    onCalibrationMessage,
    onCalibrationError,
    onUnauthorized,
  });

  useEffect(() => {
    handlersRef.current = {
      onZoneSync,
      onDeviceStatus,
      onCommandError,
      onCalibrationMessage,
      onCalibrationError,
      onUnauthorized,
    };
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

    const scheduleReconnect = (overrideMs?: number, allowFast = true) => {
      if (disposed || stopped || reconnectTimer !== null) return;
      const backoff = backoffDelay(attempt);
      const fastJittered = Math.round(FAST_RECONNECT_MAX_MS * (0.75 + Math.random() * 0.25));
      const delay =
        overrideMs !== undefined
          ? overrideMs
          : allowFast && (fastReconnectRef.current || pendingAbortsRef.current.length > 0)
            ? Math.min(backoff, fastJittered)
            : backoff;
      attempt += 1;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        void connect();
      }, delay);
    };

    const handleMessage = (msg: RemoteServerMessage) => {
      const h = handlersRef.current;
      switch (msg.type) {
        case "COMMAND_ACK": {
          const p = msg.request_id ? pending.get(msg.request_id) : undefined;
          if (p && p.kind === "zone" && msg.request_id) {
            window.clearTimeout(p.timer);
            pending.delete(msg.request_id);
            p.resolve(msg.zone);
          } else if (msg.zone) {
            h.onZoneSync(msg.zone);
          }
          break;
        }
        case "COMMAND_ERROR": {
          const err = new RemoteCommandError(
            msg.detail || "명령을 처리하지 못했습니다.",
            msg.code,
            msg.zone_id,
            msg.session_id,
          );
          const p = msg.request_id ? pending.get(msg.request_id) : undefined;
          if (p && msg.request_id) {
            // Correlated (zone command OR startCalibration): settle that promise only — never also
            // surface it through the uncorrelated handlers.
            window.clearTimeout(p.timer);
            pending.delete(msg.request_id);
            p.reject(err);
          } else if (msg.code && CALIBRATION_ERROR_CODES.has(msg.code) && h.onCalibrationError) {
            h.onCalibrationError(err);
          } else {
            h.onCommandError?.(err);
          }
          break;
        }
        case "CALIBRATION_STARTED": {
          const p = msg.request_id ? pending.get(msg.request_id) : undefined;
          if (p && p.kind === "calibration_start" && msg.request_id) {
            window.clearTimeout(p.timer);
            pending.delete(msg.request_id);
            p.resolve(msg);
          }
          // Also tell the listener (even without a pending promise, e.g. after a client timeout) so
          // its session state can never miss a session the server really started.
          h.onCalibrationMessage?.(msg);
          break;
        }
        case "CALIBRATION_STATUS":
        case "CALIBRATION_PLAY_PROBE":
        case "CALIBRATION_PLAY_REFERENCE":
        case "CALIBRATION_RESULT":
        case "CALIBRATION_CANCELLED":
        case "CALIBRATION_RESUMED":
          h.onCalibrationMessage?.(msg);
          break;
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

    // True while a ws-ticket request is in flight, so `online` cannot start a second parallel connect.
    let connecting = false;

    async function connect() {
      if (disposed || stopped || connecting || socket) return;
      // P-H5: exchange the JWT for a 30 s single-use ticket so the long-lived token never sits in a
      // WebSocket URL (proxy/access logs, browser history).
      connecting = true;
      let ticket: string;
      try {
        ticket = (await issueWsTicket(token as string)).ticket;
      } catch (err) {
        connecting = false;
        if (disposed || stopped) return;
        if (err instanceof ApiError && err.status === 401) {
          // Same as a 4401 close: the access token (and its cookie refresh) is no longer valid.
          stopped = true;
          setConnection({ token, open: false });
          handlersRef.current.onUnauthorized();
          return;
        }
        if (err instanceof ApiError && err.status === 429) {
          if (typeof err.retryAfterSec === "number" && Number.isFinite(err.retryAfterSec) && err.retryAfterSec > 0) {
            // Rate-limited: honour the server's Retry-After (capped) instead of hammering it.
            scheduleReconnect(Math.min(MAX_RETRY_AFTER_SEC, Math.ceil(err.retryAfterSec)) * 1000, false);
          } else {
            scheduleReconnect(undefined, false);
          }
          return;
        }
        // Network / 5xx: back off and retry.
        scheduleReconnect();
        return;
      }
      connecting = false;
      if (disposed || stopped || socket) return;
      let ws: WebSocket;
      try {
        ws = new WebSocket(`${getWsBaseUrl()}/ws/remote?ticket=${encodeURIComponent(ticket)}`);
      } catch {
        scheduleReconnect();
        return;
      }
      socket = ws;
      wsRef.current = ws;

      ws.onopen = () => {
        if (disposed || socket !== ws) return;
        attempt = 0;
        const aborts = pendingAbortsRef.current;
        if (aborts.length > 0) {
          pendingAbortsRef.current = [];
          for (const cmd of aborts) {
            try {
              ws.send(JSON.stringify(cmd));
            } catch {
              // socket dropped immediately; onclose handles reconnect
            }
          }
        }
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
      if (disposed || stopped || socket || connecting) return;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      attempt = 0;
      void connect();
    };

    void connect();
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
      pending.set(requestId, { kind: "zone", zoneId, resolve, reject, timer });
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

  /**
   * Starts a calibration session on the zone's paired kiosk. Resolves with the server's
   * CALIBRATION_STARTED (carries the `session_id`), rejects with RemoteCommandError when refused
   * (plan_forbidden / kiosk_offline / superseded / …) and RemoteTransportError when the socket is
   * down, drops, or the server does not answer in time. The same message is also delivered to
   * `onCalibrationMessage`.
   */
  const startCalibration = useCallback((zoneId: string, mode: CalibrationMode): Promise<CalibrationStartedMessage> => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new RemoteTransportError("실시간 연결이 없습니다."));
    }
    const requestId = newRequestId();
    const pending = pendingRef.current;
    return new Promise<CalibrationStartedMessage>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        pending.delete(requestId);
        reject(new RemoteTransportError("서버 응답 시간이 초과되었습니다."));
      }, COMMAND_TIMEOUT_MS);
      pending.set(requestId, { kind: "calibration_start", zoneId, resolve, reject, timer });
      try {
        ws.send(
          JSON.stringify({
            type: "CALIBRATION_START",
            zone_id: zoneId,
            mode,
            request_id: requestId,
          } satisfies CalibrationStartCommand)
        );
      } catch {
        window.clearTimeout(timer);
        pending.delete(requestId);
        reject(new RemoteTransportError("명령을 전송하지 못했습니다."));
      }
    });
  }, []);

  /**
   * Fire-and-forget calibration command (LEAKAGE_READY / PREVIEW / ABORT; prefer `startCalibration`
   * for START). Returns `false` when the socket is not open or the frame could not be sent. Server
   * refusals arrive via `onCalibrationError` (or `onCalibrationMessage` for CALIBRATION_CANCELLED).
   */
  const sendCalibrationCommand = useCallback((cmd: RemoteCalibrationCommand): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      if (cmd.type === "CALIBRATION_ABORT") {
        // Deduplicate by zone_id+session_id so repeated offline clicks queue once.
        const exists = pendingAbortsRef.current.some(
          (c) => c.type === "CALIBRATION_ABORT" && c.zone_id === cmd.zone_id && c.session_id === cmd.session_id
        );
        if (!exists) pendingAbortsRef.current.push(cmd);
      }
      return false;
    }
    try {
      ws.send(JSON.stringify(cmd));
      return true;
    } catch {
      if (cmd.type === "CALIBRATION_ABORT") {
        pendingAbortsRef.current.push(cmd);
      }
      return false;
    }
  }, []);

  const connected = Boolean(token) && connection.token === token && connection.open;
  return { connected, sendZoneCommand, startCalibration, sendCalibrationCommand };
}
