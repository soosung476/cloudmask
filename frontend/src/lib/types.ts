// Type-only imports: erased at compile time, so no calibration code ever enters a bundle through here.
import type {
  CalibrationMode,
  CalibrationTipCode,
  LeakageType,
  PreferenceAxes,
  PreferenceFeedback,
  PrivacyGrade,
  RoomCalibrationProfile,
  SpeakerClass,
  WireCalibrationDiagnostics as ZoneCalibrationDiagnostics,
  WireCalibrationProfile as ZoneCalibrationProfile,
} from "@/audio/calibration/types";
import type { CalibrationErrorCode, CalibrationStage } from "@/audio/calibration/workerProtocol";

export type {
  CalibrationErrorCode,
  CalibrationMode,
  CalibrationStage,
  CalibrationTipCode,
  LeakageType,
  PreferenceAxes,
  PreferenceFeedback,
  PrivacyGrade,
  RoomCalibrationProfile,
  SpeakerClass,
  ZoneCalibrationDiagnostics,
  ZoneCalibrationProfile,
};

export type SpaceMode = "cloud" | "canyon" | "deep_sea" | "blue_sky";
export type ThemeOverride = "auto" | "light" | "dark";
export type PlanTier = "trial" | "solo" | "clinic";
export type BillingCycle = "monthly" | "yearly";
export type EffectiveTier = "trial" | "solo" | "clinic" | "expired";
/** Audio state reported by the kiosk heartbeat. */
export type KioskAudioState = "running" | "locked" | "suspended" | "degraded";
/** Audio state as stored on the zone (server adds "unknown" before any heartbeat). */
export type ZoneKioskAudioState = KioskAudioState | "unknown";
/** Raw AudioContext-level state reported by CloudMaskEngine. */
export type EngineAudioState = "running" | "suspended" | "interrupted" | "closed";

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
  kiosk_audio_state?: ZoneKioskAudioState;
  kiosk_fft_active?: boolean;
  /** ISO timestamp of the last server-side change to this zone (used for schedule catch-up). */
  updated_at?: string;
  /** Room Calibration AI: true when the saved profile is currently rendered by the kiosk. */
  calibration_enabled?: boolean;
  /** Persisted profile; Clinic-only report fields are null on Solo/expired (plan-filtered). */
  calibration_profile?: ZoneCalibrationProfile | null;
  /** True when a previous profile is stored and `rollbackCalibration` can swap it back. */
  has_calibration_backup?: boolean;
  schedules: Schedule[];
}

export type ZonePatch = Partial<{
  name: string;
  space_mode: SpaceMode;
  masking_level: number;
  piano_density: number;
  master_volume: number;
  theme_override: ThemeOverride;
  fft_enabled: boolean;
  is_playing: boolean;
}>;

export type SchedulePayload = {
  days_of_week: number[];
  start_time: string;
  space_mode: SpaceMode;
  masking_level: number;
  piano_density: number;
  is_playing: boolean;
};

export type SchedulePatch = Partial<SchedulePayload & { is_active: boolean }>;

export interface Subscription {
  plan_tier: PlanTier;
  effective_tier?: EffectiveTier;
  billing_cycle: BillingCycle;
  status: string;
  max_zones: number;
  trial_ends_at: string | null;
  current_period_end: string | null;
  cancel_at_period_end?: boolean;
  has_billing_key?: boolean;
  features: {
    custom_branding: boolean;
    schedules: boolean;
    local_fft: boolean;
    multi_zone: boolean;
    /** Room Calibration Mode A (single device) + A/B tuning + rollback. */
    room_calibration_basic: boolean;
    /** Room Calibration Mode B (dual device wall leakage) + detailed STI report. */
    room_calibration_dual: boolean;
  };
}

/** Body of PUT /zones/{zone_id}/calibration. */
export interface CalibrationSavePayload {
  profile: ZoneCalibrationProfile;
  /** Also apply the profile's recommended space/masking/piano/volume sliders to the zone. */
  apply_recommended?: boolean;
  /** Calibration WS session this profile came from (server may validate / end it). */
  session_id?: string;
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

/** Response of POST /auth/{login,signup,demo,refresh}. */
export type AuthResponse = AuthSession;

/** Response of POST /auth/ws-ticket: 30 s single-use ticket for `/ws/remote?ticket=…`. */
export interface WsTicketResponse {
  ticket: string;
  expires_in: number;
}

/** Response of POST /kiosks/register and POST /kiosks/me/refresh-code. */
export type KioskRegisterResponse = KioskRegisterPayload;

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

/* ---------------- WebSocket protocol ---------------- */

export interface CommandUpdateZoneMessage {
  type: "COMMAND_UPDATE_ZONE";
  zone_id: string;
  patch: ZonePatch;
  request_id?: string;
}

export interface CommandAckMessage {
  type: "COMMAND_ACK";
  request_id?: string;
  zone_id: string;
  zone: Zone;
}

export interface CommandErrorMessage {
  type: "COMMAND_ERROR";
  request_id?: string;
  zone_id?: string;
  detail: string;
  code?: string;
  /** Calibration errors echo the session they refer to (absent when the command named none). */
  session_id?: string | null;
}

export interface DeviceStatusMessage {
  type: "DEVICE_STATUS";
  zone_id: string;
  online: boolean;
  paired: boolean;
  is_playing?: boolean;
  audio_state?: ZoneKioskAudioState;
  fft_active?: boolean;
}

export interface StateSyncMessage {
  type: "STATE_SYNC" | "PAIRING_COMPLETED";
  zone?: Zone;
  clinic?: Clinic;
  schedules?: Schedule[];
}

/** Local voice-sensor engine mode relayed in HEARTBEAT (mirrors backend SENSOR_MODES). */
export type KioskSensorMode = "off" | "ai" | "ai-degraded" | "fft-fallback";

/** HEARTBEAT audio state: "degraded" = OutputWatchdog saw a silently broken output path. */
export type KioskHeartbeatAudioState = KioskAudioState | "degraded";

export interface KioskHeartbeatMessage {
  type: "HEARTBEAT";
  is_playing: boolean;
  audio_state: KioskHeartbeatAudioState;
  fft_active: boolean;
  /** Optional, non-audio telemetry (V-M1). */
  sensor_mode?: KioskSensorMode;
  /** Sanitized to ^[a-z0-9_.:-]{1,64}$; null when the current mode is healthy. */
  fallback_reason?: string | null;
}

/* ---- Room Calibration AI relay (docs/ROOM_CALIBRATION_AI_DESIGN.md §6.5; backend/app/main.py) ---- */

/** Every stage the server relays (the client-only "idle" never travels over the wire). */
export type CalibrationActiveStage = Exclude<CalibrationStage, "idle">;

/** Remote → Server: begin a session on a zone's paired kiosk (answered by CALIBRATION_STARTED). */
export interface CalibrationStartCommand {
  type: "CALIBRATION_START";
  zone_id: string;
  mode: CalibrationMode;
  request_id?: string;
}

/** Remote → Server: Mode B — the phone is inside the counseling room, door closed. */
export interface CalibrationLeakageReadyCommand {
  type: "CALIBRATION_LEAKAGE_READY";
  zone_id: string;
  session_id: string;
  request_id?: string;
}

/**
 * Remote → Server: Mode B Step-B1 (optional) — the phone stands 1 m in front of the kiosk; the
 * kiosk captures a 3 s reference while the phone plays it (answered by CALIBRATION_PLAY_REFERENCE).
 */
export interface CalibrationReferenceReadyCommand {
  type: "CALIBRATION_REFERENCE_READY";
  zone_id: string;
  session_id: string;
  request_id?: string;
}

/** Remote → Server: A/B listening ("off" = saved profile, "bypass" = stock presets). */
export interface CalibrationPreviewCommand {
  type: "CALIBRATION_PREVIEW";
  zone_id: string;
  session_id: string;
  profile: ZoneCalibrationProfile | "off" | "bypass" | null;
  request_id?: string;
}

/** Remote → Server: cancel the zone's session (kiosk closes its mic immediately). */
export interface CalibrationAbortCommand {
  type: "CALIBRATION_ABORT";
  zone_id: string;
  session_id?: string;
  request_id?: string;
}

/** Remote → Server: re-attach to a live session after a WS reconnect (within the server grace window). */
export interface CalibrationResumeCommand {
  type: "CALIBRATION_RESUME";
  zone_id: string;
  session_id: string;
  request_id?: string;
}

export type RemoteCalibrationCommand =
  | CalibrationStartCommand
  | CalibrationReferenceReadyCommand
  | CalibrationLeakageReadyCommand
  | CalibrationPreviewCommand
  | CalibrationAbortCommand
  | CalibrationResumeCommand;

/** Server → Remote: reply to CALIBRATION_START (correlated by `request_id`). */
export interface CalibrationStartedMessage {
  type: "CALIBRATION_STARTED";
  request_id?: string;
  zone_id: string;
  session_id: string;
  mode: CalibrationMode;
}

/** Server → Remote (broadcast to the whole clinic): kiosk progress. */
export interface CalibrationStatusMessage {
  type: "CALIBRATION_STATUS";
  zone_id: string;
  session_id: string;
  stage: CalibrationActiveStage;
  progress: number;
  detail?: string | null;
}

/** Server → the initiating Remote: play the ~6s LTASS probe from this phone (Mode B; no recording). */
export interface CalibrationPlayProbeMessage {
  type: "CALIBRATION_PLAY_PROBE";
  zone_id: string;
  session_id: string;
  duration_ms: number;
}

/** Server → the owner Remote: play the 3 s LTASS reference 1 m in front of the kiosk (Mode B Step-B1). */
export interface CalibrationPlayReferenceMessage {
  type: "CALIBRATION_PLAY_REFERENCE";
  zone_id: string;
  session_id: string;
  duration_ms: number;
}

/** Server → Remote: kiosk's solved draft (Solo/expired: Clinic-only diagnostics fields are null). */
export interface CalibrationResultMessage {
  type: "CALIBRATION_RESULT";
  zone_id: string;
  session_id: string;
  draft_profile: ZoneCalibrationProfile;
}

/** Server → Remote: session ended without a commit (see `admin.calibration.cancelReasons`). */
export interface CalibrationCancelledMessage {
  type: "CALIBRATION_CANCELLED";
  zone_id: string;
  session_id: string;
  reason: string;
}

/** Server → Remote: reply to CALIBRATION_RESUME — the session is still alive and owned by this user. */
export interface CalibrationResumedMessage {
  type: "CALIBRATION_RESUMED";
  request_id?: string | null;
  zone_id: string;
  session_id: string;
  mode: CalibrationMode;
  stage: CalibrationStage;
  phase: "measuring" | "tuning";
  draft_profile?: ZoneCalibrationProfile;
}

export type RemoteCalibrationServerMessage =
  | CalibrationStartedMessage
  | CalibrationStatusMessage
  | CalibrationPlayProbeMessage
  | CalibrationPlayReferenceMessage
  | CalibrationResultMessage
  | CalibrationCancelledMessage
  | CalibrationResumedMessage;

export type RemoteServerMessage =
  | CommandAckMessage
  | CommandErrorMessage
  | DeviceStatusMessage
  | StateSyncMessage
  | RemoteCalibrationServerMessage;

/** Server → Kiosk: begin a session (kiosk shows the one-tap staff banner before opening the mic). */
export interface KioskCalibrationStartMessage {
  type: "CALIBRATION_START";
  zone_id: string;
  session_id: string;
  mode: CalibrationMode;
}

/** Server → Kiosk: Mode B — the phone is placed; run the leakage capture window. */
export interface KioskCalibrationStartLeakageMessage {
  type: "CALIBRATION_START_LEAKAGE";
  zone_id: string;
  session_id: string;
}

/** Server → Kiosk: Mode B Step-B1 — capture the phone's 3 s reference played 1 m in front. */
export interface CalibrationStartReferenceMessage {
  type: "CALIBRATION_START_REFERENCE";
  zone_id: string;
  session_id: string;
}

/** Server → Kiosk: A/B preview via `engine.setCalibrationPreview` (profile | "off" | "bypass"). */
export interface KioskCalibrationPreviewMessage {
  type: "CALIBRATION_PREVIEW";
  zone_id: string;
  session_id: string;
  profile: ZoneCalibrationProfile | "off" | "bypass" | null;
}

/** Server → Kiosk: stop measuring now and release the microphone. */
export interface KioskCalibrationAbortMessage {
  type: "CALIBRATION_ABORT";
  zone_id: string;
  session_id: string;
  reason: string;
}

export type KioskServerMessage =
  | StateSyncMessage
  | { type: "UNPAIRED" }
  | { type: "HEARTBEAT_ACK"; server_time?: string }
  | KioskCalibrationStartMessage
  | KioskCalibrationStartLeakageMessage
  | CalibrationStartReferenceMessage
  | KioskCalibrationPreviewMessage
  | KioskCalibrationAbortMessage;

/** Kiosk → Server: stage/progress for the active session (server relays to remotes). */
export interface KioskCalibrationStatusOutgoing {
  type: "CALIBRATION_STATUS";
  session_id: string;
  stage: CalibrationActiveStage;
  progress: number;
  detail?: string;
}

/** Kiosk → Server: scalar-only draft profile (no audio ever leaves the device). */
export interface KioskCalibrationResultOutgoing {
  type: "CALIBRATION_RESULT";
  session_id: string;
  draft_profile: RoomCalibrationProfile;
}

export type KioskOutgoingMessage =
  | KioskHeartbeatMessage
  | KioskCalibrationStatusOutgoing
  | KioskCalibrationResultOutgoing;

export const SPACE_ORDER: SpaceMode[] =["cloud", "canyon", "deep_sea", "blue_sky"];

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
