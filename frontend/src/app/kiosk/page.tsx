"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import QRCode from "qrcode";
import {
  Mic,
  MicOff,
  Pause,
  Play,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Volume2,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import { CloudMaskEngine } from "@/audio/CloudMaskEngine";
import type { PianoNoteEvent } from "@/audio/PianoGenerator";
import { AtmosphereCanvas } from "@/components/AtmosphereCanvas";
import { api, getApiBaseUrl, getWsBaseUrl } from "@/lib/api";
import { getMessages } from "@/lib/i18n";
import {
  resolveIsDark,
  SPACE_ORDER,
  SPACE_SPECS,
  type Clinic,
  type Schedule,
  type SpaceMode,
  type ThemeOverride,
  type Zone,
} from "@/lib/types";

const DEVICE_TOKEN_KEY = "cloudmask_kiosk_device_token";
const CACHED_BOOTSTRAP_KEY = "cloudmask_kiosk_cached_state";

type KioskViewState = "loading" | "pairing" | "active";

const DEFAULT_PREVIEW_ZONE: Zone = {
  id: "local-preview",
  clinic_id: "local-preview",
  name: "1층 대기실 (미리보기)",
  space_mode: "cloud",
  masking_level: 68,
  piano_density: 55,
  master_volume: 65,
  theme_override: "auto",
  fft_enabled: false,
  is_playing: true,
  paired: false,
  device_online: false,
  schedules: [],
};

const DEFAULT_PREVIEW_CLINIC: Clinic = {
  id: "local-preview",
  name: "CloudMask 안심 디스플레이",
  category: "counseling",
  logo_url: null,
  custom_notice: "대화 프라이버시 음향 보호 중 · 음성 녹음 기능 없음",
  default_theme: "auto",
  timezone: "Asia/Seoul",
};

export default function KioskPage() {
  const t = getMessages("ko");
  const engineRef = useRef<CloudMaskEngine | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const heartbeatTimerRef = useRef<number | null>(null);
  const lastScheduleKeyRef = useRef<string>("");

  const [viewState, setViewState] = useState<KioskViewState>("loading");
  const [isPreviewMode, setIsPreviewMode] = useState(false);
  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [qrSvg, setQrSvg] = useState<string>("");
  const [wsConnected, setWsConnected] = useState(false);
  const [audioUnlocked, setAudioUnlocked] = useState(false);
  const [controlsOpen, setControlsOpen] = useState(false);
  const [latestNote, setLatestNote] = useState<PianoNoteEvent | null>(null);
  const [fftBoostDb, setFftBoostDb] = useState(0);
  const [serverOffline, setServerOffline] = useState(false);

  const [zone, setZone] = useState<Zone>(DEFAULT_PREVIEW_ZONE);
  const [clinic, setClinic] = useState<Clinic>(DEFAULT_PREVIEW_CLINIC);
  const [schedules, setSchedules] = useState<Schedule[]>([]);

  // Persist last known state locally so clinic Wi-Fi hiccups never break kiosk display/audio
  const cacheState = useCallback((z: Zone, c: Clinic, s: Schedule[]) => {
    try {
      localStorage.setItem(CACHED_BOOTSTRAP_KEY, JSON.stringify({ zone: z, clinic: c, schedules: s }));
    } catch {
      // Ignore quota errors
    }
  }, []);

  // Initialize Web Audio hybrid engine once
  useEffect(() => {
    const engine = new CloudMaskEngine({
      onNote: (ev) => setLatestNote(ev),
      onFftUpdate: (boostDb) => setFftBoostDb(boostDb),
    });
    engineRef.current = engine;
    return () => {
      engine.dispose();
      engineRef.current = null;
    };
  }, []);

  // Sync zone changes into audio engine once audio is unlocked by initial tap
  useEffect(() => {
    if (!audioUnlocked || !engineRef.current) return;
    void engineRef.current.applyState({
      spaceMode: zone.space_mode,
      maskingLevel: zone.masking_level,
      pianoDensity: zone.piano_density,
      masterVolume: zone.master_volume,
      fftEnabled: zone.fft_enabled,
      isPlaying: zone.is_playing,
    });
  }, [
    audioUnlocked,
    zone.space_mode,
    zone.masking_level,
    zone.piano_density,
    zone.master_volume,
    zone.fft_enabled,
    zone.is_playing,
  ]);

  // Generate QR code SVG whenever pairingCode changes
  useEffect(() => {
    if (!pairingCode || typeof window === "undefined") {
      setQrSvg("");
      return;
    }
    const pairUrl = `${window.location.origin}/app?pair=${pairingCode}`;
    QRCode.toString(pairUrl, {
      type: "svg",
      margin: 1,
      width: 152,
      color: { dark: "#1A1E21", light: "#00000000" },
    })
      .then((svg) => setQrSvg(svg))
      .catch(() => setQrSvg(""));
  }, [pairingCode]);

  const connectKioskWs = useCallback(
    (deviceToken: string) => {
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      if (reconnectTimerRef.current) {
        window.clearTimeout(reconnectTimerRef.current);
      }

      const ws = new WebSocket(`${getWsBaseUrl()}/ws/kiosk?token=${encodeURIComponent(deviceToken)}`);
      wsRef.current = ws;

      ws.onopen = () => {
        setWsConnected(true);
        setServerOffline(false);
        if (heartbeatTimerRef.current) window.clearInterval(heartbeatTimerRef.current);
        heartbeatTimerRef.current = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "HEARTBEAT", is_playing: audioUnlocked }));
          }
        }, 25000);
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === "PAIRING_COMPLETED" || msg.type === "STATE_SYNC") {
            if (msg.zone) setZone(msg.zone);
            if (msg.clinic) setClinic(msg.clinic);
            if (Array.isArray(msg.schedules)) setSchedules(msg.schedules);
            if (msg.zone && msg.clinic) {
              cacheState(msg.zone, msg.clinic, msg.schedules || []);
            }
            setIsPreviewMode(false);
            setPairingCode(null);
            setViewState("active");
          } else if (msg.type === "UNPAIRED") {
            localStorage.removeItem(DEVICE_TOKEN_KEY);
            localStorage.removeItem(CACHED_BOOTSTRAP_KEY);
            engineRef.current?.stop();
            setAudioUnlocked(false);
            window.location.reload();
          }
        } catch {
          // Ignore malformed WS message
        }
      };

      ws.onclose = (ev) => {
        setWsConnected(false);
        if (heartbeatTimerRef.current) {
          window.clearInterval(heartbeatTimerRef.current);
          heartbeatTimerRef.current = null;
        }
        if (ev.code === 4401) {
          localStorage.removeItem(DEVICE_TOKEN_KEY);
          return;
        }
        // Only auto-reconnect if WS was previously established; otherwise same-origin HTTP sync takes over silently
        if (ev.wasClean) {
          reconnectTimerRef.current = window.setTimeout(() => {
            connectKioskWs(deviceToken);
          }, 5000);
        }
      };

      ws.onerror = () => {
        setWsConnected(false);
      };
    },
    [audioUnlocked, cacheState]
  );

  // Bootstrap or register anonymous kiosk device (zero login required)
  const initializeKiosk = useCallback(async () => {
    setViewState("loading");
    try {
      let token = localStorage.getItem(DEVICE_TOKEN_KEY);
      if (token) {
        try {
          const boot = await api.kioskBootstrap(token);
          if (boot.paired && boot.zone && boot.clinic) {
            setZone(boot.zone);
            setClinic(boot.clinic);
            setSchedules(boot.schedules || []);
            cacheState(boot.zone, boot.clinic, boot.schedules || []);
            setViewState("active");
            connectKioskWs(token);
            return;
          }
          if (!boot.paired && boot.pairing_code) {
            setPairingCode(boot.pairing_code);
            setViewState("pairing");
            connectKioskWs(token);
            return;
          }
        } catch {
          localStorage.removeItem(DEVICE_TOKEN_KEY);
          token = null;
        }
      }

      const reg = await api.registerKiosk(navigator.userAgent || "CloudMask Kiosk");
      localStorage.setItem(DEVICE_TOKEN_KEY, reg.device_token);
      setPairingCode(reg.pairing_code);
      setViewState("pairing");
      connectKioskWs(reg.device_token);
    } catch {
      // Offline recovery: restore cached state if available, otherwise offer standalone preview
      setServerOffline(true);
      try {
        const cached = localStorage.getItem(CACHED_BOOTSTRAP_KEY);
        if (cached) {
          const parsed = JSON.parse(cached);
          if (parsed.zone && parsed.clinic) {
            setZone(parsed.zone);
            setClinic(parsed.clinic);
            setSchedules(parsed.schedules || []);
            setViewState("active");
            return;
          }
        }
      } catch {
        // Ignore parse failure
      }
      setIsPreviewMode(true);
      setViewState("active");
    }
  }, [cacheState, connectKioskWs]);

  useEffect(() => {
    void initializeKiosk();
    return () => {
      wsRef.current?.close();
      if (reconnectTimerRef.current) window.clearTimeout(reconnectTimerRef.current);
      if (heartbeatTimerRef.current) window.clearInterval(heartbeatTimerRef.current);
    };
  }, [initializeKiosk]);

  // Same-origin HTTP sync fallback when direct cross-port WebSocket is unavailable
  useEffect(() => {
    if (isPreviewMode || wsConnected || viewState === "loading") return;
    const id = window.setInterval(async () => {
      const token = localStorage.getItem(DEVICE_TOKEN_KEY);
      if (!token) return;
      try {
        const boot = await api.kioskBootstrap(token);
        setServerOffline(false);
        if (boot.paired && boot.zone && boot.clinic) {
          setZone(boot.zone);
          setClinic(boot.clinic);
          setSchedules(boot.schedules || []);
          cacheState(boot.zone, boot.clinic, boot.schedules || []);
          setPairingCode(null);
          setViewState("active");
        } else if (!boot.paired && boot.pairing_code) {
          setPairingCode(boot.pairing_code);
          if (viewState === "active") {
            engineRef.current?.stop();
            setAudioUnlocked(false);
            setViewState("pairing");
          }
        }
      } catch (err) {
        // If unpaired/revoked (401), re-register fresh pairing code
        if (err && typeof err === "object" && "status" in err && (err as { status: number }).status === 401) {
          localStorage.removeItem(DEVICE_TOKEN_KEY);
          localStorage.removeItem(CACHED_BOOTSTRAP_KEY);
          engineRef.current?.stop();
          setAudioUnlocked(false);
          void initializeKiosk();
        }
      }
    }, 2000);
    return () => window.clearInterval(id);
  }, [isPreviewMode, wsConnected, viewState, cacheState, initializeKiosk]);

  // Offline-capable local schedule evaluator (runs every 30 seconds)
  useEffect(() => {
    if (viewState !== "active" || schedules.length === 0) return;
    const checkSchedules = () => {
      const now = new Date();
      const day = now.getDay() === 0 ? 7 : now.getDay(); // 1=Mon..7=Sun
      const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
      const match = schedules.find(
        (s) => s.is_active && s.days_of_week.includes(day) && s.start_time === hhmm
      );
      if (!match) return;
      const key = `${now.toDateString()}_${match.id}`;
      if (lastScheduleKeyRef.current === key) return;
      lastScheduleKeyRef.current = key;
      setZone((prev) => ({
        ...prev,
        space_mode: match.space_mode,
        masking_level: match.masking_level,
        piano_density: match.piano_density,
        is_playing: match.is_playing,
      }));
    };
    const id = window.setInterval(checkSchedules, 30000);
    return () => window.clearInterval(id);
  }, [viewState, schedules]);

  const handleUnlockAudio = async () => {
    if (!engineRef.current) return;
    await engineRef.current.start({
      spaceMode: zone.space_mode,
      maskingLevel: zone.masking_level,
      pianoDensity: zone.piano_density,
      masterVolume: zone.master_volume,
      fftEnabled: zone.fft_enabled,
      isPlaying: true,
    });
    setZone((prev) => ({ ...prev, is_playing: true }));
    setAudioUnlocked(true);
  };

  const handleLocalTogglePlay = async () => {
    if (!audioUnlocked) {
      await handleUnlockAudio();
      return;
    }
    setZone((prev) => ({ ...prev, is_playing: !prev.is_playing }));
  };

  const handleEnterPreview = async () => {
    setIsPreviewMode(true);
    setZone(DEFAULT_PREVIEW_ZONE);
    setClinic(DEFAULT_PREVIEW_CLINIC);
    setViewState("active");
    await handleUnlockAudio();
  };

  const handleResetPairing = () => {
    localStorage.removeItem(DEVICE_TOKEN_KEY);
    localStorage.removeItem(CACHED_BOOTSTRAP_KEY);
    engineRef.current?.stop();
    setAudioUnlocked(false);
    setIsPreviewMode(false);
    setControlsOpen(false);
    void initializeKiosk();
  };

  const isDark = useMemo(
    () => resolveIsDark(zone.space_mode, zone.theme_override),
    [zone.space_mode, zone.theme_override]
  );

  const spaceSpec = SPACE_SPECS[zone.space_mode];
  const spaceCopy = t.spaces[zone.space_mode];
  const formattedCode = pairingCode ? `${pairingCode.slice(0, 3)} ${pairingCode.slice(3)}` : "--- ---";
  const logoSrc = clinic.logo_url ? `${getApiBaseUrl()}${clinic.logo_url}` : null;

  // Pairing Screen (Zero-Login Kiosk Security)
  if (viewState === "loading" || viewState === "pairing") {
    return (
      <div className="surface-grain relative flex min-h-screen flex-col justify-between bg-[#F6F4EF] px-6 py-8 text-[#1A1E21]">
        <header className="mx-auto flex w-full max-w-4xl items-center justify-between">
          <Link href="/" className="flex items-center gap-2.5">
            <span className="h-2.5 w-2.5 rounded-full bg-[#264653]" />
            <span className="font-editorial text-lg font-semibold">CloudMask</span>
          </Link>
          <span className="inline-flex items-center gap-1.5 text-xs text-[#545D63]">
            {wsConnected ? (
              <>
                <Wifi className="h-3.5 w-3.5 text-[#264653]" />
                실시간 페어링 대기 중
              </>
            ) : (
              <>
                <WifiOff className="h-3.5 w-3.5" />
                연결 준비 중
              </>
            )}
          </span>
        </header>

        <main className="mx-auto my-10 w-full max-w-3xl">
          <div className="rounded-2xl border border-[#1A1E21]/10 bg-[#FBF9F5] p-8 shadow-[0_20px_50px_rgba(26,30,33,0.06)] sm:p-12">
            <p className="text-xs font-medium tracking-[0.14em] text-[#7A838A] uppercase">
              Zero-Login Kiosk Pairing
            </p>
            <h1 className="font-editorial mt-2 text-2xl font-medium sm:text-3xl">
              대기실 태블릿을 안전하게 연결합니다
            </h1>
            <p className="mt-2 text-sm leading-relaxed text-[#545D63]">
              공용 태블릿에는 원장님 계정을 로그인하지 않습니다. 스마트폰의{" "}
              <Link href="/app" className="font-medium text-[#264653] underline underline-offset-4">
                원장님 리모컨(/app)
              </Link>
              에서 아래 6자리 코드를 입력하거나 QR을 스캔하면 즉시 안심 디스플레이로 전환됩니다.
            </p>

            <div className="mt-8 grid items-center gap-8 border-y border-[#1A1E21]/10 py-8 sm:grid-cols-[1.2fr_0.8fr]">
              <div>
                <div className="text-xs text-[#7A838A]">6자리 페어링 코드 (10분 유효)</div>
                <div
                  id="kiosk-pairing-code"
                  className="mt-2 font-mono text-5xl font-semibold tracking-[0.14em] text-[#1A1E21] sm:text-6xl"
                >
                  {viewState === "loading" ? "··· ···" : formattedCode}
                </div>
                <div className="mt-4 flex flex-wrap gap-2.5">
                  <button
                    id="kiosk-refresh-code"
                    type="button"
                    onClick={handleResetPairing}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[#1A1E21]/15 px-4 py-2 text-xs font-medium text-[#1A1E21] transition hover:bg-[#ECE8DF]"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    코드 새로 발급
                  </button>
                  <button
                    id="kiosk-preview-btn"
                    type="button"
                    onClick={() => void handleEnterPreview()}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[#264653] px-4 py-2 text-xs font-medium text-[#F6F4EF] transition hover:bg-[#1D3640]"
                  >
                    <Play className="h-3.5 w-3.5 fill-current" />
                    연동 없이 안심 디스플레이 바로 체험
                  </button>
                </div>
              </div>

              <div className="flex flex-col items-center justify-center rounded-xl border border-[#1A1E21]/10 bg-[#F4F1EA] p-4">
                {qrSvg ? (
                  <div
                    className="flex h-40 w-40 items-center justify-center overflow-hidden [&>svg]:h-full [&>svg]:w-full"
                    dangerouslySetInnerHTML={{ __html: qrSvg }}
                    aria-label="키오스크 연동 QR 코드"
                  />
                ) : (
                  <div className="flex h-40 w-40 items-center justify-center text-xs text-[#7A838A]">
                    QR 생성 중
                  </div>
                )}
                <span className="mt-2 text-[11px] text-[#545D63]">스마트폰 카메라로 스캔</span>
              </div>
            </div>

            <div className="mt-6 flex items-center gap-2 text-xs text-[#545D63]">
              <ShieldCheck className="h-4 w-4 shrink-0 text-[#264653]" />
              <span>이 기기는 기본적으로 마이크 권한을 요청하지 않으며, 어떠한 음성도 녹음하지 않습니다.</span>
            </div>
          </div>
        </main>

        <footer className="mx-auto flex w-full max-w-4xl items-center justify-between text-xs text-[#7A838A]">
          <span>CloudMask Kiosk PWA</span>
          <Link href="/app" className="underline underline-offset-4 hover:text-[#1A1E21]">
            원장님 리모컨 열기 →
          </Link>
        </footer>
      </div>
    );
  }

  // Active Visible Privacy Reassurance Display
  const textPrimary = isDark ? "text-[#F2EFE8]" : "text-[#1A1E21]";
  const textSecondary = isDark ? "text-[#C5CED4]" : "text-[#4D565C]";
  const textMuted = isDark ? "text-[#92A0A8]" : "text-[#6F787E]";
  const surfaceGlass = isDark
    ? "border-white/12 bg-[#0F1418]/55 text-[#F2EFE8]"
    : "border-[#1A1E21]/10 bg-[#FAF8F4]/72 text-[#1A1E21]";

  const privacyLabel = zone.fft_enabled
    ? t.privacySealFft
    : clinic.custom_notice || t.privacySealDefault;

  return (
    <div className={`relative h-screen w-screen overflow-hidden select-none transition-colors duration-1000 ${textPrimary}`}>
      {/* Full-bleed Organic 4-Space Atmosphere */}
      <div className="absolute inset-0">
        <AtmosphereCanvas
          mode={zone.space_mode}
          themeOverride={zone.theme_override}
          isPlaying={audioUnlocked && zone.is_playing}
          latestNote={latestNote}
        />
      </div>

      {/* Subtle architectural texture overlay */}
      <div className="surface-grain pointer-events-none absolute inset-0" />

      {/* Content Layer */}
      <div className="relative z-10 flex h-full flex-col justify-between p-6 sm:p-10">
        {/* Top Clinic Identity Bar */}
        <header className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-3.5">
            {logoSrc ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={logoSrc}
                alt={clinic.name}
                className="h-9 max-w-[140px] rounded object-contain"
              />
            ) : (
              <span
                className={`h-2.5 w-2.5 rounded-full ${isDark ? "bg-[#A9C7D4]" : "bg-[#264653]"}`}
              />
            )}
            <div>
              <div className="font-editorial text-lg font-medium tracking-tight sm:text-xl">
                {clinic.name}
              </div>
              <div className={`text-xs ${textMuted}`}>{zone.name}</div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] backdrop-blur-md ${surfaceGlass}`}
            >
              {isPreviewMode ? (
                <span>로컬 미리보기 모드</span>
              ) : serverOffline ? (
                <>
                  <WifiOff className="h-3 w-3" />
                  <span>오프라인 자율 재생</span>
                </>
              ) : (
                <>
                  <Wifi className="h-3 w-3" />
                  <span>{wsConnected ? "실시간 WS 연동됨" : "실시간 원격 연동됨"}</span>
                </>
              )}
            </span>
          </div>
        </header>

        {/* Center Serene Focal Area */}
        <main className="mx-auto flex max-w-xl flex-col items-center text-center">
          <p className={`text-xs font-medium tracking-[0.2em] uppercase ${textMuted}`}>
            {spaceSpec.labelEn} · Acoustic Privacy
          </p>
          <h1 className="font-editorial mt-3 text-5xl font-medium tracking-tight sm:text-6xl">
            {spaceCopy.name}
          </h1>
          <p className={`mt-4 max-w-md text-sm leading-relaxed sm:text-base ${textSecondary}`}>
            {spaceCopy.desc}
          </p>

          {!audioUnlocked ? (
            <button
              id="kiosk-unlock-audio"
              type="button"
              onClick={() => void handleUnlockAudio()}
              className={`mt-9 inline-flex cursor-pointer items-center gap-2.5 rounded-full px-7 py-3.5 text-sm font-medium shadow-lg transition ${
                isDark
                  ? "bg-[#F4F1EA] text-[#14191D] hover:bg-white"
                  : "bg-[#1A1E21] text-[#F6F4EF] hover:bg-[#2F363B]"
              }`}
            >
              <Play className="h-4 w-4 fill-current" />
              음향 보호 시작하기
            </button>
          ) : (
            <div className={`mt-8 flex items-center gap-4 text-xs font-mono ${textMuted}`}>
              <span>{zone.is_playing ? "ACTIVE" : "PAUSED"}</span>
              <span>·</span>
              <span>MASK {zone.masking_level}%</span>
              <span>·</span>
              <span>PIANO {zone.piano_density}%</span>
              {zone.fft_enabled && (
                <>
                  <span>·</span>
                  <span>FFT +{fftBoostDb.toFixed(1)}dB</span>
                </>
              )}
            </div>
          )}
        </main>

        {/* Bottom Visible Privacy Reassurance Seal + Discreet Local Control Trigger */}
        <footer className="flex flex-wrap items-end justify-between gap-4">
          <div
            id="privacy-reassurance-seal"
            className={`inline-flex items-center gap-2.5 rounded-full border px-4 py-2.5 text-xs backdrop-blur-md sm:text-sm ${surfaceGlass}`}
          >
            <ShieldCheck className="h-4 w-4 shrink-0" />
            <span className="font-medium">{privacyLabel}</span>
            {zone.fft_enabled ? (
              <Mic className="h-3.5 w-3.5 opacity-75" />
            ) : (
              <MicOff className="h-3.5 w-3.5 opacity-60" />
            )}
          </div>

          <div className="flex items-center gap-2">
            {audioUnlocked && (
              <button
                id="kiosk-play-pause"
                type="button"
                onClick={() => void handleLocalTogglePlay()}
                aria-label={zone.is_playing ? "일시정지" : "재생"}
                className={`inline-flex h-10 w-10 cursor-pointer items-center justify-center rounded-full border backdrop-blur-md transition ${surfaceGlass}`}
              >
                {zone.is_playing ? (
                  <Pause className="h-4 w-4" />
                ) : (
                  <Play className="h-4 w-4 fill-current" />
                )}
              </button>
            )}
            <button
              id="kiosk-open-controls"
              type="button"
              onClick={() => setControlsOpen((v) => !v)}
              aria-label="로컬 제어 열기"
              className={`inline-flex h-10 w-10 cursor-pointer items-center justify-center rounded-full border backdrop-blur-md transition ${surfaceGlass}`}
            >
              {controlsOpen ? (
                <X className="h-4 w-4" />
              ) : (
                <SlidersHorizontal className="h-4 w-4" />
              )}
            </button>
          </div>
        </footer>
      </div>

      {/* Discreet Local Staff Controls Drawer */}
      {controlsOpen && (
        <aside
          className={`absolute right-6 bottom-24 z-20 w-80 max-w-[calc(100vw-3rem)] rounded-2xl border p-5 shadow-2xl backdrop-blur-xl ${surfaceGlass}`}
        >
          <div className="flex items-center justify-between border-b border-current/12 pb-3">
            <span className="text-xs font-semibold tracking-wide uppercase">현장 빠른 제어</span>
            <Link href="/app" className="text-xs underline underline-offset-4 opacity-80">
              원격 리모컨 →
            </Link>
          </div>

          <div className="mt-4 space-y-4">
            {/* 4-Space switcher */}
            <div>
              <div className="mb-1.5 text-[11px] opacity-70">공간 모드</div>
              <div className="grid grid-cols-2 gap-1.5">
                {SPACE_ORDER.map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setZone((p) => ({ ...p, space_mode: m }))}
                    className={`cursor-pointer rounded-lg border px-2.5 py-2 text-xs font-medium transition ${
                      zone.space_mode === m
                        ? isDark
                          ? "border-white bg-white text-[#14191D]"
                          : "border-[#1A1E21] bg-[#1A1E21] text-[#F6F4EF]"
                        : "border-current/15 hover:bg-current/5"
                    }`}
                  >
                    {SPACE_SPECS[m].labelKo}
                  </button>
                ))}
              </div>
            </div>

            {/* Sliders */}
            <div>
              <div className="mb-1 flex justify-between text-[11px] opacity-75">
                <span>마스킹 강도</span>
                <span className="font-mono">{zone.masking_level}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                value={zone.masking_level}
                onChange={(e) => setZone((p) => ({ ...p, masking_level: Number(e.target.value) }))}
                className={isDark ? "cm-slider-dark" : "cm-slider"}
              />
            </div>

            <div>
              <div className="mb-1 flex justify-between text-[11px] opacity-75">
                <span>피아노 밀도</span>
                <span className="font-mono">{zone.piano_density}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                value={zone.piano_density}
                onChange={(e) => setZone((p) => ({ ...p, piano_density: Number(e.target.value) }))}
                className={isDark ? "cm-slider-dark" : "cm-slider"}
              />
            </div>

            <div>
              <div className="mb-1 flex justify-between text-[11px] opacity-75">
                <span className="inline-flex items-center gap-1">
                  <Volume2 className="h-3 w-3" /> 마스터 볼륨
                </span>
                <span className="font-mono">{zone.master_volume}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                value={zone.master_volume}
                onChange={(e) => setZone((p) => ({ ...p, master_volume: Number(e.target.value) }))}
                className={isDark ? "cm-slider-dark" : "cm-slider"}
              />
            </div>

            {/* Theme Override */}
            <div>
              <div className="mb-1.5 text-[11px] opacity-70">병원 조명 맞춤 테마</div>
              <div className="grid grid-cols-3 gap-1.5 text-[11px]">
                {(
                  [
                    { id: "auto", label: "공간 연동" },
                    { id: "light", label: "라이트 고정" },
                    { id: "dark", label: "다크 고정" },
                  ] as Array<{ id: ThemeOverride; label: string }>
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setZone((p) => ({ ...p, theme_override: opt.id }))}
                    className={`cursor-pointer rounded-md border py-1.5 font-medium transition ${
                      zone.theme_override === opt.id
                        ? "border-current bg-current/15"
                        : "border-current/15 opacity-75"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Optional Local FFT Toggle */}
            <div className="flex items-center justify-between border-t border-current/12 pt-3 text-xs">
              <div>
                <div className="font-medium">선택적 로컬 FFT 감응</div>
                <div className="text-[11px] opacity-65">기본 OFF · 녹음 없이 대역만 측정</div>
              </div>
              <button
                type="button"
                onClick={() => setZone((p) => ({ ...p, fft_enabled: !p.fft_enabled }))}
                className={`cursor-pointer rounded-full px-3 py-1 text-[11px] font-medium ${
                  zone.fft_enabled
                    ? "bg-[#264653] text-white"
                    : "border border-current/20 opacity-75"
                }`}
              >
                {zone.fft_enabled ? "ON" : "OFF"}
              </button>
            </div>

            <button
              type="button"
              onClick={handleResetPairing}
              className="w-full cursor-pointer rounded-lg border border-current/20 py-2 text-xs opacity-80 transition hover:bg-current/10"
            >
              페어링 코드 화면으로 돌아가기
            </button>
          </div>
        </aside>
      )}
    </div>
  );
}
