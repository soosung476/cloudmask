export type SpaceMode = "cloud" | "canyon" | "deep_sea" | "blue_sky";
export type ThemeOverride = "auto" | "light" | "dark";
export type PlanTier = "trial" | "solo" | "clinic";
export type BillingCycle = "monthly" | "yearly";

export interface Clinic {
  id: string;
  name: string;
  category: string;
  logo_url: string | null;
  custom_notice: string | null;
  default_theme: ThemeOverride;
  timezone: string;
}

export interface Schedule {
  id: string;
  zone_id: string;
  days_of_week: number[];
  start_time: string;
  space_mode: SpaceMode;
  masking_level: number;
  piano_density: number;
  is_playing: boolean;
  is_active: boolean;
}

export interface Zone {
  id: string;
  clinic_id: string;
  name: string;
  space_mode: SpaceMode;
  masking_level: number;
  piano_density: number;
  master_volume: number;
  theme_override: ThemeOverride;
  fft_enabled: boolean;
  is_playing: boolean;
  paired: boolean;
  device_online: boolean;
  schedules: Schedule[];
}

export interface Subscription {
  plan_tier: PlanTier;
  billing_cycle: BillingCycle;
  status: string;
  max_zones: number;
  trial_ends_at: string | null;
  current_period_end: string | null;
  has_billing_key: boolean;
  features: {
    custom_branding: boolean;
    schedules: boolean;
    local_fft: boolean;
    multi_zone: boolean;
  };
}

export interface PaymentLog {
  id: string;
  order_id: string;
  plan_tier: string;
  billing_cycle: string;
  amount_krw: number;
  status: string;
  receipt_url: string | null;
  paid_at: string;
}

export interface AuthSession {
  access_token: string;
  user_id: string;
  email: string;
  name: string;
  clinic_id: string;
  clinic_name: string;
  plan_tier: string;
}

export interface KioskRegisterPayload {
  device_id: string;
  device_token: string;
  pairing_code: string;
  pairing_expires_at: string;
}

export interface KioskBootstrapPayload {
  paired: boolean;
  device_id: string;
  pairing_code?: string | null;
  pairing_expires_at?: string | null;
  zone?: Zone | null;
  clinic?: Clinic | null;
  schedules: Schedule[];
}

export const SPACE_ORDER: SpaceMode[] = ["cloud", "canyon", "deep_sea", "blue_sky"];

export interface SpaceVisualSpec {
  mode: SpaceMode;
  defaultDark: boolean;
  labelKo: string;
  labelEn: string;
  useCaseKo: string;
  bandLabel: string;
  reverbLabel: string;
  scaleLabel: string;
}

export const SPACE_SPECS: Record<SpaceMode, SpaceVisualSpec> = {
  cloud: {
    mode: "cloud",
    defaultDark: false,
    labelKo: "구름",
    labelEn: "Cloud",
    useCaseKo: "병원 대기실 · 라운지",
    bandLabel: "400Hz–3.0kHz 에어 패드",
    reverbLabel: "RT60 2.0s 포근한 홀",
    scaleLabel: "Eb Pentatonic Add9",
  },
  canyon: {
    mode: "canyon",
    defaultDark: true,
    labelKo: "협곡",
    labelEn: "Canyon",
    useCaseKo: "상담실 문 앞 · 복도",
    bandLabel: "600Hz–3.8kHz 바람 분산",
    reverbLabel: "RT60 3.2s 넓은 잔향",
    scaleLabel: "A Suspended 5ths",
  },
  deep_sea: {
    mode: "deep_sea",
    defaultDark: true,
    labelKo: "깊은바다",
    labelEn: "Deep Sea",
    useCaseKo: "방음이 약한 인접 방",
    bandLabel: "250Hz–2.2kHz 저중역 밀도",
    reverbLabel: "RT60 2.4s 심해 감쇄",
    scaleLabel: "D Dorian 저음 공명",
  },
  blue_sky: {
    mode: "blue_sky",
    defaultDark: false,
    labelKo: "파란하늘",
    labelEn: "Blue Sky",
    useCaseKo: "개원 · 마감 · 휴식 시간",
    bandLabel: "마스킹 최소화 (-24dB)",
    reverbLabel: "RT60 1.2s 투명한 공간",
    scaleLabel: "C Lydian 개방 보이싱",
  },
};

export function resolveIsDark(mode: SpaceMode, override: ThemeOverride): boolean {
  if (override === "light") return false;
  if (override === "dark") return true;
  return SPACE_SPECS[mode].defaultDark;
}
