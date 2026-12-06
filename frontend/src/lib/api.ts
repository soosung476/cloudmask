import type {
  AuthSession,
  BillingCycle,
  Clinic,
  KioskBootstrapPayload,
  KioskRegisterPayload,
  PaymentLog,
  Schedule,
  SpaceMode,
  Subscription,
  ThemeOverride,
  Zone,
} from "./types";

export function getApiBaseUrl(): string {
  if (process.env.NEXT_PUBLIC_API_URL) {
    return process.env.NEXT_PUBLIC_API_URL.replace(/\/$/, "");
  }
  return "";
}

export function getWsBaseUrl(): string {
  if (process.env.NEXT_PUBLIC_WS_URL) {
    return process.env.NEXT_PUBLIC_WS_URL.replace(/\/$/, "");
  }
  if (typeof window !== "undefined") {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${window.location.hostname}:8000`;
  }
  return "ws://localhost:8000";
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(
  path: string,
  options: RequestInit & { token?: string; deviceToken?: string } = {}
): Promise<T> {
  const { token, deviceToken, headers, ...rest } = options;
  const mergedHeaders = new Headers(headers);
  if (!(rest.body instanceof FormData) && !mergedHeaders.has("Content-Type")) {
    mergedHeaders.set("Content-Type", "application/json");
  }
  if (token) {
    mergedHeaders.set("Authorization", `Bearer ${token}`);
  }
  if (deviceToken) {
    mergedHeaders.set("X-Device-Token", deviceToken);
  }

  const res = await fetch(`${getApiBaseUrl()}${path}`, {
    ...rest,
    headers: mergedHeaders,
  });

  if (res.status === 204) {
    return undefined as T;
  }

  const text = await res.text();
  let data: { detail?: string } | null = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      throw new ApiError(res.status, `서버 응답 오류 (${res.status}): ${text.slice(0, 140)}`);
    }
  }
  if (!res.ok) {
    throw new ApiError(res.status, data?.detail || "요청을 처리하지 못했습니다.");
  }
  return data as T;
}

export const api = {
  signup(payload: {
    email: string;
    password: string;
    name: string;
    clinic_name: string;
    category: string;
  }) {
    return request<AuthSession>("/api/v1/auth/signup", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  login(payload: { email: string; password: string }) {
    return request<AuthSession>("/api/v1/auth/login", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  demoLogin() {
    return request<AuthSession>("/api/v1/auth/demo", { method: "POST" });
  },
  getClinic(token: string) {
    return request<Clinic>("/api/v1/clinics/me", { token });
  },
  updateClinic(
    token: string,
    payload: Partial<Pick<Clinic, "name" | "category" | "custom_notice" | "default_theme">>
  ) {
    return request<Clinic>("/api/v1/clinics/me", {
      method: "PATCH",
      token,
      body: JSON.stringify(payload),
    });
  },
  uploadClinicLogo(token: string, file: File) {
    const form = new FormData();
    form.append("file", file);
    return request<Clinic>("/api/v1/clinics/me/logo", {
      method: "POST",
      token,
      body: form,
    });
  },
  listZones(token: string) {
    return request<Zone[]>("/api/v1/zones", { token });
  },
  createZone(token: string, payload: { name: string; space_mode: SpaceMode }) {
    return request<Zone>("/api/v1/zones", {
      method: "POST",
      token,
      body: JSON.stringify(payload),
    });
  },
  updateZone(
    token: string,
    zoneId: string,
    payload: Partial<{
      name: string;
      space_mode: SpaceMode;
      masking_level: number;
      piano_density: number;
      master_volume: number;
      theme_override: ThemeOverride;
      fft_enabled: boolean;
      is_playing: boolean;
    }>
  ) {
    return request<Zone>(`/api/v1/zones/${zoneId}`, {
      method: "PATCH",
      token,
      body: JSON.stringify(payload),
    });
  },
  deleteZone(token: string, zoneId: string) {
    return request<void>(`/api/v1/zones/${zoneId}`, {
      method: "DELETE",
      token,
    });
  },
  registerKiosk(userAgent: string) {
    return request<KioskRegisterPayload>("/api/v1/kiosks/register", {
      method: "POST",
      body: JSON.stringify({ user_agent: userAgent }),
    });
  },
  pairKiosk(token: string, payload: { pairing_code: string; zone_id: string }) {
    return request<Zone>("/api/v1/kiosks/pair", {
      method: "POST",
      token,
      body: JSON.stringify(payload),
    });
  },
  unpairKiosk(token: string, zoneId: string) {
    return request<Zone>(`/api/v1/kiosks/${zoneId}/unpair`, {
      method: "POST",
      token,
    });
  },
  kioskBootstrap(deviceToken: string) {
    return request<KioskBootstrapPayload>("/api/v1/kiosks/me/bootstrap", {
      deviceToken,
    });
  },
  createSchedule(
    token: string,
    zoneId: string,
    payload: {
      days_of_week: number[];
      start_time: string;
      space_mode: SpaceMode;
      masking_level: number;
      piano_density: number;
      is_playing: boolean;
    }
  ) {
    return request<Schedule>(`/api/v1/zones/${zoneId}/schedules`, {
      method: "POST",
      token,
      body: JSON.stringify(payload),
    });
  },
  deleteSchedule(token: string, zoneId: string, scheduleId: string) {
    return request<void>(`/api/v1/zones/${zoneId}/schedules/${scheduleId}`, {
      method: "DELETE",
      token,
    });
  },
  getSubscription(token: string) {
    return request<Subscription>("/api/v1/billing/subscription", { token });
  },
  issueTossKey(
    token: string,
    payload: {
      auth_key: string;
      customer_key: string;
      plan_tier: "solo" | "clinic";
      billing_cycle: BillingCycle;
    }
  ) {
    return request<Subscription>("/api/v1/billing/toss/issue-key", {
      method: "POST",
      token,
      body: JSON.stringify(payload),
    });
  },
  changePlan(token: string, payload: { plan_tier: "solo" | "clinic"; billing_cycle: BillingCycle }) {
    return request<Subscription>("/api/v1/billing/plan", {
      method: "PATCH",
      token,
      body: JSON.stringify(payload),
    });
  },
  cancelSubscription(token: string) {
    return request<Subscription>("/api/v1/billing/cancel", {
      method: "POST",
      token,
    });
  },
  billingHistory(token: string) {
    return request<PaymentLog[]>("/api/v1/billing/history", { token });
  },
};
