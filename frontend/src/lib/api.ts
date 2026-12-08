import type {
  AuthResponse,
  BillingCycle,
  CalibrationSavePayload,
  Clinic,
  KioskBootstrapPayload,
  KioskRegisterResponse,
  PaymentLog,
  Schedule,
  SchedulePatch,
  SchedulePayload,
  SpaceMode,
  Subscription,
  ThemeOverride,
  WsTicketResponse,
  Zone,
  ZonePatch,
} from "./types";

export function getApiBaseUrl(): string {
  if (process.env.NEXT_PUBLIC_API_URL) {
    return process.env.NEXT_PUBLIC_API_URL.replace(/\/$/, "");
  }
  return "";
}

/** Port served by the Next.js dev / standalone server (`next dev`, `next start`, Docker `frontend`). */
const NEXT_SERVER_PORT = "3000";
/** Port the FastAPI backend listens on when it is not behind a reverse proxy. */
const BACKEND_DIRECT_PORT = "8000";

/**
 * WebSocket base URL resolution:
 * 1. NEXT_PUBLIC_WS_URL (explicit override, e.g. wss://ws.example.com)
 * 2. Page served directly by the Next.js server on :3000 — localhost dev, Docker Compose, or a
 *    LAN tablet opening http://192.168.x.x:3000. Next route handlers cannot proxy WebSocket
 *    upgrades, so connect straight to the backend on <hostname>:8000.
 * 3. Otherwise (standard 80/443 behind a reverse proxy that forwards /ws/* to the backend):
 *    same origin, wss:// on HTTPS so we never produce mixed-content ws:// URLs.
 */
export function getWsBaseUrl(): string {
  if (process.env.NEXT_PUBLIC_WS_URL) {
    return process.env.NEXT_PUBLIC_WS_URL.replace(/\/$/, "");
  }
  if (typeof window === "undefined") {
    return `ws://localhost:${BACKEND_DIRECT_PORT}`;
  }
  const { protocol, hostname, host, port } = window.location;
  const wsProto = protocol === "https:" ? "wss:" : "ws:";
  if (port === NEXT_SERVER_PORT) {
    // IPv6 literals already carry brackets in `hostname` (e.g. "[::1]").
    return `${wsProto}//${hostname}:${BACKEND_DIRECT_PORT}`;
  }
  return `${wsProto}//${host}`;
}

export class ApiError extends Error {
  status: number;
  code?: string;
  /** Seconds from a `Retry-After` header on HTTP 429 (P-H5); undefined when absent/invalid. */
  retryAfterSec?: number;
  constructor(status: number, message: string, code?: string, retryAfterSec?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    if (retryAfterSec !== undefined) this.retryAfterSec = retryAfterSec;
  }
}

/** True when the error means "could not reach the server" rather than a server decision. */
export function isNetworkError(err: unknown): boolean {
  if (err instanceof ApiError) return err.status === 0 || err.status === 502 || err.status === 503 || err.status === 504;
  return err instanceof TypeError || (err instanceof DOMException && err.name === "AbortError");
}

/* ---------------- access-token refresh plumbing ---------------- */

type TokenListener = (session: AuthResponse | null) => void;
const tokenListeners = new Set<TokenListener>();
let refreshInFlight: Promise<AuthResponse> | null = null;

/**
 * Subscribe to access-token rotations performed transparently by the client (401 → refresh →
 * retry). `null` is emitted when the refresh cookie is gone and the user must log in again.
 */
export function onAuthTokenChange(listener: TokenListener): () => void {
  tokenListeners.add(listener);
  return () => tokenListeners.delete(listener);
}

function emitToken(session: AuthResponse | null) {
  for (const l of tokenListeners) {
    try {
      l(session);
    } catch {
      // A broken listener must not break the request pipeline.
    }
  }
}

/** Single-flight refresh: concurrent 401s share one POST /auth/refresh. */
function refreshAccessToken(): Promise<AuthResponse> {
  if (!refreshInFlight) {
    refreshInFlight = rawRequest<AuthResponse>("/api/v1/auth/refresh", { method: "POST" })
      .then((session) => {
        emitToken(session);
        return session;
      })
      .catch((err) => {
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          emitToken(null);
        }
        throw err;
      })
      .finally(() => {
        refreshInFlight = null;
      });
  }
  return refreshInFlight;
}

type RequestOptions = RequestInit & {
  token?: string;
  deviceToken?: string;
  /** Internal: disables the 401 refresh-and-retry (used for auth endpoints themselves). */
  skipAuthRefresh?: boolean;
  timeoutMs?: number;
};

const DEFAULT_TIMEOUT_MS = 15000;

async function rawRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { token, deviceToken, headers, timeoutMs = DEFAULT_TIMEOUT_MS, ...rest } = options;
  delete (rest as { skipAuthRefresh?: boolean }).skipAuthRefresh;
  const mergedHeaders = new Headers(headers);
  if (rest.body !== undefined && !(rest.body instanceof FormData) && !mergedHeaders.has("Content-Type")) {
    mergedHeaders.set("Content-Type", "application/json");
  }
  if (!mergedHeaders.has("Accept")) mergedHeaders.set("Accept", "application/json");
  if (token) mergedHeaders.set("Authorization", `Bearer ${token}`);
  if (deviceToken) mergedHeaders.set("X-Device-Token", deviceToken);

  let res: Response;
  try {
    res = await fetch(`${getApiBaseUrl()}${path}`, {
      ...rest,
      headers: mergedHeaders,
      credentials: "include",
      cache: "no-store",
      signal: rest.signal ?? AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new ApiError(0, "서버에 연결할 수 없습니다. 네트워크 상태를 확인해 주세요.", "network_error");
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const retryAfterSec = res.status === 429 ? parseRetryAfter(res.headers.get("Retry-After")) : undefined;
  const text = await res.text();
  let data: { detail?: unknown; code?: string } | null = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      throw new ApiError(
        res.status,
        `서버 응답 오류 (${res.status}): ${text.slice(0, 140)}`,
        undefined,
        retryAfterSec,
      );
    }
  }
  if (!res.ok) {
    throw new ApiError(
      res.status,
      formatDetail(data?.detail) || "요청을 처리하지 못했습니다.",
      data?.code,
      retryAfterSec,
    );
  }
  return data as T;
}

/** Numeric-seconds `Retry-After` only (the HTTP-date form is ignored). */
function parseRetryAfter(value: string | null): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed || !/^\d+(\.\d+)?$/.test(trimmed)) return undefined;
  const sec = Number(trimmed);
  return Number.isFinite(sec) ? sec : undefined;
}

function formatDetail(detail: unknown): string {
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    // FastAPI validation errors: [{loc, msg, type}, ...]
    return detail
      .map((d) => (d && typeof d === "object" && "msg" in d ? String((d as { msg: unknown }).msg) : ""))
      .filter(Boolean)
      .join(" / ");
  }
  return "";
}

/**
 * Authenticated request with transparent refresh: on 401 for a bearer-token call we refresh the
 * access token via the HttpOnly cookie once, then retry with the new token.
 */
async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  try {
    return await rawRequest<T>(path, options);
  } catch (err) {
    const canRefresh =
      err instanceof ApiError && err.status === 401 && Boolean(options.token) && !options.skipAuthRefresh;
    if (!canRefresh) throw err;
    let fresh: AuthResponse;
    try {
      fresh = await refreshAccessToken();
    } catch {
      throw err; // surface the original 401
    }
    if (options.body instanceof ReadableStream) throw err; // body already consumed
    return rawRequest<T>(path, { ...options, token: fresh.access_token });
  }
}

/**
 * POST /api/v1/auth/ws-ticket → 30 s single-use ticket for `/ws/remote?ticket=…`.
 * Goes through `request()` so an expired access token is refreshed once via the cookie.
 */
export function issueWsTicket(token: string): Promise<WsTicketResponse> {
  return request<WsTicketResponse>("/api/v1/auth/ws-ticket", { method: "POST", token, timeoutMs: 10_000 });
}

export const api = {
  /* ---------- auth ---------- */
  signup(payload: { email: string; password: string; name: string; clinic_name: string; category: string }) {
    return rawRequest<AuthResponse>("/api/v1/auth/signup", { method: "POST", body: JSON.stringify(payload) });
  },
  login(payload: { email: string; password: string }) {
    return rawRequest<AuthResponse>("/api/v1/auth/login", { method: "POST", body: JSON.stringify(payload) });
  },
  demoLogin() {
    return rawRequest<AuthResponse>("/api/v1/auth/demo", { method: "POST" });
  },
  /** Exchanges the HttpOnly refresh cookie for a fresh access token (single-flight). */
  refreshAuth() {
    return refreshAccessToken();
  },
  /** Short-lived single-use ticket so the JWT never appears in a WebSocket URL. */
  issueWsTicket(token: string) {
    return issueWsTicket(token);
  },
  /** Revokes the refresh cookie server-side. Never throws. */
  async logoutAuth(): Promise<void> {
    try {
      await rawRequest<void>("/api/v1/auth/logout", { method: "POST", timeoutMs: 5000 });
    } catch {
      // Logging out locally must always succeed even if the server is unreachable.
    }
  },

  /* ---------- clinic ---------- */
  getClinic(token: string) {
    return request<Clinic>("/api/v1/clinics/me", { token });
  },
  updateClinic(token: string, payload: Partial<Pick<Clinic, "name" | "category" | "custom_notice" | "default_theme">>) {
    return request<Clinic>("/api/v1/clinics/me", { method: "PATCH", token, body: JSON.stringify(payload) });
  },
  uploadClinicLogo(token: string, file: File) {
    const form = new FormData();
    form.append("file", file);
    return request<Clinic>("/api/v1/clinics/me/logo", { method: "POST", token, body: form, timeoutMs: 30000 });
  },
  deleteClinicLogo(token: string) {
    return request<Clinic>("/api/v1/clinics/me/logo", { method: "DELETE", token });
  },

  /* ---------- zones ---------- */
  listZones(token: string) {
    return request<Zone[]>("/api/v1/zones", { token });
  },
  createZone(token: string, payload: { name: string; space_mode: SpaceMode }) {
    return request<Zone>("/api/v1/zones", { method: "POST", token, body: JSON.stringify(payload) });
  },
  updateZone(token: string, zoneId: string, payload: ZonePatch & { theme_override?: ThemeOverride }) {
    return request<Zone>(`/api/v1/zones/${zoneId}`, { method: "PATCH", token, body: JSON.stringify(payload) });
  },
  deleteZone(token: string, zoneId: string) {
    return request<void>(`/api/v1/zones/${zoneId}`, { method: "DELETE", token });
  },
  bulkSetPlayback(token: string, isPlaying: boolean) {
    return request<Zone[]>("/api/v1/zones/bulk/playback", {
      method: "POST",
      token,
      body: JSON.stringify({ is_playing: isPlaying }),
    });
  },

  /* ---------- room calibration (docs/ROOM_CALIBRATION_AI_DESIGN.md §6.4) ---------- */
  /** Commit a profile (previous one is kept as backup) and enable it; server broadcasts STATE_SYNC. */
  saveCalibration(token: string, zoneId: string, body: CalibrationSavePayload) {
    return request<Zone>(`/api/v1/zones/${zoneId}/calibration`, {
      method: "PUT",
      token,
      body: JSON.stringify(body),
    });
  },
  /** One-tap ON/OFF of the saved profile (enabling without a profile is rejected by the server). */
  toggleCalibration(token: string, zoneId: string, enabled: boolean) {
    return request<Zone>(`/api/v1/zones/${zoneId}/calibration/toggle`, {
      method: "PATCH",
      token,
      body: JSON.stringify({ enabled }),
    });
  },
  /** Swap the current profile with the stored backup. */
  rollbackCalibration(token: string, zoneId: string) {
    return request<Zone>(`/api/v1/zones/${zoneId}/calibration/rollback`, { method: "POST", token });
  },
  /** Delete the profile (back to stock presets) and disable calibration. */
  resetCalibration(token: string, zoneId: string) {
    return request<Zone>(`/api/v1/zones/${zoneId}/calibration`, { method: "DELETE", token });
  },

  /* ---------- kiosks ---------- */
  registerKiosk(userAgent: string) {
    return rawRequest<KioskRegisterResponse>("/api/v1/kiosks/register", {
      method: "POST",
      body: JSON.stringify({ user_agent: userAgent }),
    });
  },
  pairKiosk(token: string, payload: { pairing_code: string; zone_id: string }) {
    return request<Zone>("/api/v1/kiosks/pair", { method: "POST", token, body: JSON.stringify(payload) });
  },
  unpairKiosk(token: string, zoneId: string) {
    return request<Zone>(`/api/v1/kiosks/${zoneId}/unpair`, { method: "POST", token });
  },
  kioskBootstrap(deviceToken: string) {
    return rawRequest<KioskBootstrapPayload>("/api/v1/kiosks/me/bootstrap", { deviceToken });
  },
  refreshKioskCode(deviceToken: string) {
    return rawRequest<KioskRegisterResponse>("/api/v1/kiosks/me/refresh-code", {
      method: "POST",
      deviceToken,
    });
  },

  /* ---------- schedules ---------- */
  createSchedule(token: string, zoneId: string, payload: SchedulePayload) {
    return request<Schedule>(`/api/v1/zones/${zoneId}/schedules`, {
      method: "POST",
      token,
      body: JSON.stringify(payload),
    });
  },
  updateSchedule(token: string, zoneId: string, scheduleId: string, patch: SchedulePatch) {
    return request<Schedule>(`/api/v1/zones/${zoneId}/schedules/${scheduleId}`, {
      method: "PATCH",
      token,
      body: JSON.stringify(patch),
    });
  },
  deleteSchedule(token: string, zoneId: string, scheduleId: string) {
    return request<void>(`/api/v1/zones/${zoneId}/schedules/${scheduleId}`, { method: "DELETE", token });
  },

  /* ---------- billing ---------- */
  getSubscription(token: string) {
    return request<Subscription>("/api/v1/billing/subscription", { token });
  },
  issueTossKey(
    token: string,
    payload: { auth_key: string; customer_key: string; plan_tier: "solo" | "clinic"; billing_cycle: BillingCycle }
  ) {
    return request<Subscription>("/api/v1/billing/toss/issue-key", {
      method: "POST",
      token,
      body: JSON.stringify(payload),
    });
  },
  changePlan(token: string, payload: { plan_tier: "solo" | "clinic"; billing_cycle: BillingCycle }) {
    return request<Subscription>("/api/v1/billing/plan", { method: "PATCH", token, body: JSON.stringify(payload) });
  },
  cancelSubscription(token: string) {
    return request<Subscription>("/api/v1/billing/cancel", { method: "POST", token });
  },
  billingHistory(token: string) {
    return request<PaymentLog[]>("/api/v1/billing/history", { token });
  },
};
