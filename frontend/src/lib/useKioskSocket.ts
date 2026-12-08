"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getWsBaseUrl } from "./api";
import type { KioskHeartbeatMessage, KioskOutgoingMessage, KioskServerMessage } from "./types";

/** Reconnect delays: 1s → 2s → 5s → 15s (then stays at 15s). */
export const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 15000] as const;
export const KIOSK_HEARTBEAT_INTERVAL_MS = 30000;
/** Close code used by the backend when the device token is unknown/revoked. */
export const WS_CLOSE_UNAUTHORIZED = 4401;
/**
 * Close code used by the backend when another tab/device opened a socket with the same device
 * token and took over. Terminal: auto-reconnecting would kick the other tab, which would then
 * kick us back — an endless 1s tug-of-war. Only an explicit user action reconnects.
 */
export const WS_CLOSE_REPLACED = 4409;

export function backoffDelay(attempt: number): number {
  return RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
}

export type KioskHeartbeatPayload = Omit<KioskHeartbeatMessage, "type">;

interface UseKioskSocketOptions {
  /** Device token; `null` disables the socket entirely. */
  deviceToken: string | null;
  onMessage: (msg: KioskServerMessage) => void;
  /** Called once when the server says this device is no longer paired/authorized (UNPAIRED / 4401). */
  onRevoked: (reason: "unpaired" | "unauthorized") => void;
  /**
   * Called when the server closed with 4409 because the same kiosk was opened in another
   * tab/device. The socket stays stopped until `reconnect()` is called.
   */
  onReplaced?: () => void;
  /** Read at send time, so it always reflects the latest audio state without reconnecting. */
  getHeartbeat: () => KioskHeartbeatPayload;
}

/**
 * Single long-lived kiosk WebSocket.
 *
 * - Depends ONLY on the device token (plus an explicit reconnect counter): audio unlock, zone
 *   changes, etc. never tear it down.
 * - Reconnects on any unexpected close with exponential backoff; reconnects immediately when the
 *   browser comes back online.
 * - Stops for good on unmount, on an explicit UNPAIRED message, or on close code 4401.
 * - Pauses on close code 4409 (replaced by another tab/device) until `reconnect()` is called.
 * - Every timer is owned by the effect run and cleared in cleanup (no zombie reconnects).
 */
export function useKioskSocket({ deviceToken, onMessage, onRevoked, onReplaced, getHeartbeat }: UseKioskSocketOptions) {
  const [connection, setConnection] = useState<{ token: string | null; open: boolean }>({
    token: null,
    open: false,
  });
  /** Bumped by `reconnect()` to restart the socket effect after a terminal 4409 close. */
  const [generation, setGeneration] = useState(0);
  const wsRef = useRef<WebSocket | null>(null);
  const onMessageRef = useRef(onMessage);
  const onRevokedRef = useRef(onRevoked);
  const onReplacedRef = useRef(onReplaced);
  const getHeartbeatRef = useRef(getHeartbeat);

  useEffect(() => {
    onMessageRef.current = onMessage;
    onRevokedRef.current = onRevoked;
    onReplacedRef.current = onReplaced;
    getHeartbeatRef.current = getHeartbeat;
  });

  useEffect(() => {
    if (!deviceToken) return;

    let disposed = false;
    let stopped = false;
    let attempt = 0;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let heartbeatTimer: number | null = null;

    const clearTimers = () => {
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (heartbeatTimer !== null) window.clearInterval(heartbeatTimer);
      reconnectTimer = null;
      heartbeatTimer = null;
    };

    const sendHeartbeat = (ws: WebSocket) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.send(JSON.stringify({ type: "HEARTBEAT", ...getHeartbeatRef.current() } satisfies KioskHeartbeatMessage));
      } catch {
        // Socket closing; onclose will schedule the reconnect.
      }
    };

    const revoke = (reason: "unpaired" | "unauthorized") => {
      if (stopped) return;
      stopped = true;
      clearTimers();
      onRevokedRef.current(reason);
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

    function connect() {
      if (disposed || stopped) return;
      let ws: WebSocket;
      try {
        ws = new WebSocket(`${getWsBaseUrl()}/ws/kiosk?token=${encodeURIComponent(deviceToken as string)}`);
      } catch {
        scheduleReconnect();
        return;
      }
      socket = ws;
      wsRef.current = ws;

      ws.onopen = () => {
        if (disposed || socket !== ws) return;
        attempt = 0;
        setConnection({ token: deviceToken, open: true });
        sendHeartbeat(ws);
        if (heartbeatTimer !== null) window.clearInterval(heartbeatTimer);
        heartbeatTimer = window.setInterval(() => sendHeartbeat(ws), KIOSK_HEARTBEAT_INTERVAL_MS);
      };

      ws.onmessage = (event) => {
        if (disposed || socket !== ws) return;
        let msg: KioskServerMessage;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return; // malformed frame
        }
        if (msg.type === "UNPAIRED") {
          revoke("unpaired");
          ws.close(1000, "unpaired");
          return;
        }
        onMessageRef.current(msg);
      };

      ws.onerror = () => {
        // onclose always follows; reconnect decision happens there.
      };

      ws.onclose = (ev) => {
        if (socket !== ws) return;
        socket = null;
        if (wsRef.current === ws) wsRef.current = null;
        if (heartbeatTimer !== null) {
          window.clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (disposed) return;
        setConnection({ token: deviceToken, open: false });
        if (ev.code === WS_CLOSE_UNAUTHORIZED) {
          revoke("unauthorized");
          return;
        }
        if (ev.code === WS_CLOSE_REPLACED) {
          // Terminal for this effect run: no backoff, no "online" reconnect.
          stopped = true;
          clearTimers();
          onReplacedRef.current?.();
          return;
        }
        // Any other close (network drop, server restart, proxy idle timeout, even a "clean" 1000
        // we didn't ask for) → reconnect with backoff.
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
      clearTimers();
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
    // `generation` is intentionally a dependency: bumping it restarts the socket after 4409.
  }, [deviceToken, generation]);

  /**
   * Explicit user-initiated reconnect (e.g. "Reconnect" after this kiosk was replaced by another
   * tab). Takes over the slot again; the other tab then receives 4409 and pauses itself.
   */
  const reconnect = useCallback(() => {
    setGeneration((g) => g + 1);
  }, []);

  /** Push an immediate heartbeat (e.g. right after audio unlock or play/pause). */
  const sendHeartbeatNow = useCallback(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify({ type: "HEARTBEAT", ...getHeartbeatRef.current() } satisfies KioskHeartbeatMessage));
    } catch {
      // ignore
    }
  }, []);

  /**
   * Send a kiosk → server message (e.g. CALIBRATION_STATUS / CALIBRATION_RESULT). Returns `true`
   * only when the frame was handed to an open socket; callers must not assume delivery otherwise.
   */
  const sendMessage = useCallback((payload: KioskOutgoingMessage): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }, []);

  const connected = Boolean(deviceToken) && connection.token === deviceToken && connection.open;
  return { connected, sendHeartbeatNow, sendMessage, reconnect };
}
