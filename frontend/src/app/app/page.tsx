"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  CalendarClock,
  Check,
  CreditCard,
  Link2,
  LogOut,
  Mic,
  MicOff,
  Palette,
  Pause,
  Play,
  Plus,
  Radio,
  ShieldCheck,
  Trash2,
  Unlink,
  Upload,
  Wifi,
} from "lucide-react";
import { api, ApiError, getApiBaseUrl, getWsBaseUrl } from "@/lib/api";
import {
  SPACE_ORDER,
  SPACE_SPECS,
  type AuthSession,
  type BillingCycle,
  type Clinic,
  type PaymentLog,
  type SpaceMode,
  type Subscription,
  type ThemeOverride,
  type Zone,
} from "@/lib/types";

const SESSION_KEY = "cloudmask_admin_session";

type DashboardTab = "remote" | "schedules" | "branding" | "billing";

const DAY_LABELS: Array<{ num: number; label: string }> = [
  { num: 1, label: "월" },
  { num: 2, label: "화" },
  { num: 3, label: "수" },
  { num: 4, label: "목" },
  { num: 5, label: "금" },
  { num: 6, label: "토" },
  { num: 7, label: "일" },
];

function AdminDashboardInner() {
  const searchParams = useSearchParams();
  const wsRef = useRef<WebSocket | null>(null);

  const [session, setSession] = useState<AuthSession | null>(null);
  const [authMode, setAuthMode] = useState<"signup" | "login">("signup");
  const [authError, setAuthError] = useState<string>("");
  const [authLoading, setAuthLoading] = useState(false);

  // Auth form fields
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [clinicName, setClinicName] = useState("");
  const [category, setCategory] = useState("counseling");

  // App state
  const [tab, setTab] = useState<DashboardTab>("remote");
  const [clinic, setClinic] = useState<Clinic | null>(null);
  const [zones, setZones] = useState<Zone[]>([]);
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  const [payments, setPayments] = useState<PaymentLog[]>([]);
  const [wsConnected, setWsConnected] = useState(false);
  const [toast, setToast] = useState<string>("");

  // Zone creation & pairing modals
  const [newZoneName, setNewZoneName] = useState("");
  const [newZoneMode, setNewZoneMode] = useState<SpaceMode>("canyon");
  const [pairTargetZoneId, setPairTargetZoneId] = useState<string>("");
  const [pairCodeInput, setPairCodeInput] = useState<string>("");

  // Schedule form
  const [schedZoneId, setSchedZoneId] = useState<string>("");
  const [schedDays, setSchedDays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [schedTime, setSchedTime] = useState("09:00");
  const [schedMode, setSchedMode] = useState<SpaceMode>("cloud");
  const [schedMasking, setSchedMasking] = useState(65);
  const [schedPiano, setSchedPiano] = useState(55);

  // Branding form
  const [brandName, setBrandName] = useState("");
  const [brandNotice, setBrandNotice] = useState("");
  const [brandTheme, setBrandTheme] = useState<ThemeOverride>("auto");

  // Billing UI
  const [billingCycle, setBillingCycle] = useState<BillingCycle>("monthly");

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast(""), 3200);
  }, []);

  // Load saved session
  useEffect(() => {
    try {
      const saved = localStorage.getItem(SESSION_KEY);
      if (saved) setSession(JSON.parse(saved));
    } catch {
      // Ignore
    }
  }, []);

  // Pre-fill pairing code if scanned from kiosk QR
  useEffect(() => {
    const code = searchParams.get("pair");
    if (code && /^\d{6}$/.test(code)) {
      setPairCodeInput(code);
    }
  }, [searchParams]);

  const loadWorkspace = useCallback(async (token: string) => {
    try {
      const [c, z, sub, hist] = await Promise.all([
        api.getClinic(token),
        api.listZones(token),
        api.getSubscription(token),
        api.billingHistory(token),
      ]);
      setClinic(c);
      setBrandName(c.name);
      setBrandNotice(c.custom_notice || "");
      setBrandTheme(c.default_theme);
      setZones(z);
      if (z.length > 0) {
        setSchedZoneId((prev) => prev || z[0].id);
        setPairTargetZoneId((prev) => prev || z[0].id);
      }
      setSubscription(sub);
      setPayments(hist);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        localStorage.removeItem(SESSION_KEY);
        setSession(null);
      }
    }
  }, []);

  useEffect(() => {
    if (!session) return;
    void loadWorkspace(session.access_token);

    const ws = new WebSocket(
      `${getWsBaseUrl()}/ws/remote?token=${encodeURIComponent(session.access_token)}`
    );
    wsRef.current = ws;

    ws.onopen = () => setWsConnected(true);
    ws.onclose = () => setWsConnected(false);
    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === "STATE_SYNC" && msg.zone) {
          setZones((prev) =>
            prev.map((z) => (z.id === msg.zone.id ? { ...z, ...msg.zone } : z))
          );
        } else if (msg.type === "DEVICE_STATUS") {
          setZones((prev) =>
            prev.map((z) =>
              z.id === msg.zone_id
                ? {
                    ...z,
                    paired: Boolean(msg.paired),
                    device_online: Boolean(msg.online),
                  }
                : z
            )
          );
        }
      } catch {
        // Ignore
      }
    };

    return () => {
      ws.close();
      wsRef.current = null;
    };
  }, [session, loadWorkspace]);

  // Same-origin HTTP live status refresh fallback when direct cross-port WebSocket is unavailable
  useEffect(() => {
    if (!session || wsConnected) return;
    const id = window.setInterval(() => {
      api
        .listZones(session.access_token)
        .then((freshZones) => setZones(freshZones))
        .catch(() => {});
    }, 3000);
    return () => window.clearInterval(id);
  }, [session, wsConnected]);

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError("");
    setAuthLoading(true);
    try {
      const res =
        authMode === "signup"
          ? await api.signup({
              email,
              password,
              name,
              clinic_name: clinicName,
              category,
            })
          : await api.login({ email, password });
      localStorage.setItem(SESSION_KEY, JSON.stringify(res));
      setSession(res);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "로그인에 실패했습니다.");
    } finally {
      setAuthLoading(false);
    }
  };

  const handleDemoLogin = async () => {
    setAuthError("");
    setAuthLoading(true);
    try {
      const res = await api.demoLogin();
      localStorage.setItem(SESSION_KEY, JSON.stringify(res));
      setSession(res);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "데모 서버에 연결하지 못했습니다.");
    } finally {
      setAuthLoading(false);
    }
  };

  const handleLogout = () => {
    localStorage.removeItem(SESSION_KEY);
    setSession(null);
    wsRef.current?.close();
  };

  const sendZonePatch = async (
    zoneId: string,
    patch: Partial<{
      space_mode: SpaceMode;
      masking_level: number;
      piano_density: number;
      master_volume: number;
      theme_override: ThemeOverride;
      fft_enabled: boolean;
      is_playing: boolean;
    }>
  ) => {
    if (!session) return;
    // Optimistic UI update
    setZones((prev) => prev.map((z) => (z.id === zoneId ? { ...z, ...patch } : z)));

    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN && patch.fft_enabled === undefined) {
      wsRef.current.send(
        JSON.stringify({ type: "COMMAND_UPDATE_ZONE", zone_id: zoneId, patch })
      );
      return;
    }

    try {
      const updated = await api.updateZone(session.access_token, zoneId, patch);
      setZones((prev) => prev.map((z) => (z.id === zoneId ? updated : z)));
    } catch (err) {
      showToast(err instanceof Error ? err.message : "업데이트에 실패했습니다.");
      void loadWorkspace(session.access_token);
    }
  };

  const handleCreateZone = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session || !newZoneName.trim()) return;
    try {
      const created = await api.createZone(session.access_token, {
        name: newZoneName.trim(),
        space_mode: newZoneMode,
      });
      setZones((prev) => [...prev, created]);
      setNewZoneName("");
      showToast(`'${created.name}' 존이 추가되었습니다.`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "존을 추가하지 못했습니다.");
    }
  };

  const handleDeleteZone = async (zoneId: string) => {
    if (!session) return;
    try {
      await api.deleteZone(session.access_token, zoneId);
      setZones((prev) => prev.filter((z) => z.id !== zoneId));
      showToast("존이 삭제되었습니다.");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "삭제하지 못했습니다.");
    }
  };

  const handlePairKiosk = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session || !pairTargetZoneId || pairCodeInput.replace(/\s/g, "").length !== 6) return;
    try {
      const updated = await api.pairKiosk(session.access_token, {
        pairing_code: pairCodeInput.replace(/\s/g, ""),
        zone_id: pairTargetZoneId,
      });
      setZones((prev) => prev.map((z) => (z.id === updated.id ? updated : z)));
      setPairCodeInput("");
      showToast("대기실 태블릿이 실시간으로 페어링되었습니다.");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "페어링에 실패했습니다.");
    }
  };

  const handleUnpairKiosk = async (zoneId: string) => {
    if (!session) return;
    try {
      const updated = await api.unpairKiosk(session.access_token, zoneId);
      setZones((prev) => prev.map((z) => (z.id === zoneId ? updated : z)));
      showToast("태블릿 연결이 안전하게 해제되었습니다.");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "연결 해제에 실패했습니다.");
    }
  };

  const handleAddSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session || !schedZoneId) return;
    try {
      await api.createSchedule(session.access_token, schedZoneId, {
        days_of_week: schedDays,
        start_time: schedTime,
        space_mode: schedMode,
        masking_level: schedMasking,
        piano_density: schedPiano,
        is_playing: true,
      });
      await loadWorkspace(session.access_token);
      showToast("영업시간 자동 스케줄이 등록되었습니다.");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "스케줄 등록에 실패했습니다.");
    }
  };

  const handleDeleteSchedule = async (zoneId: string, scheduleId: string) => {
    if (!session) return;
    try {
      await api.deleteSchedule(session.access_token, zoneId, scheduleId);
      await loadWorkspace(session.access_token);
      showToast("스케줄이 삭제되었습니다.");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "삭제하지 못했습니다.");
    }
  };

  const handleSaveBranding = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session) return;
    try {
      const updated = await api.updateClinic(session.access_token, {
        name: brandName,
        custom_notice: brandNotice,
        default_theme: brandTheme,
      });
      setClinic(updated);
      showToast("병원 브랜딩과 안심 문구가 대기실에 즉시 반영되었습니다.");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "저장에 실패했습니다.");
    }
  };

  const handleLogoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !session) return;
    try {
      const updated = await api.uploadClinicLogo(session.access_token, file);
      setClinic(updated);
      showToast("병원 로고가 업로드되었습니다.");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "로고 업로드에 실패했습니다.");
    }
  };

  const handleSubscribeToss = async (tier: "solo" | "clinic") => {
    if (!session || !clinic) return;
    try {
      const sub = await api.issueTossKey(session.access_token, {
        auth_key: `toss_sandbox_auth_${Date.now()}`,
        customer_key: `cust_${clinic.id.slice(0, 12)}`,
        plan_tier: tier,
        billing_cycle: billingCycle,
      });
      setSubscription(sub);
      const hist = await api.billingHistory(session.access_token);
      setPayments(hist);
      showToast(
        `${tier === "clinic" ? "Clinic" : "Solo"} 정기구독이 활성화되었습니다 (토스페이먼츠 테스트 모드).`
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : "결제 처리에 실패했습니다.");
    }
  };

  // Unauthenticated View: 14-Day Trial Signup / Login + Instant Demo
  if (!session) {
    return (
      <div className="surface-grain flex min-h-screen flex-col justify-between bg-[var(--bg-alabaster)] px-6 py-8">
        <header className="mx-auto flex w-full max-w-4xl items-center justify-between">
          <Link href="/" className="flex items-center gap-2.5">
            <span className="h-2.5 w-2.5 rounded-full bg-[#264653]" />
            <span className="font-editorial text-lg font-semibold">CloudMask</span>
          </Link>
          <Link href="/kiosk" className="text-xs text-[var(--ink-secondary)] underline underline-offset-4">
            대기실 키오스크 열기
          </Link>
        </header>

        <main className="mx-auto my-10 w-full max-w-md rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] p-8 shadow-[0_20px_50px_rgba(26,30,33,0.06)]">
          <div className="flex rounded-full border border-[var(--border-hairline)] bg-[#F1EEE7] p-1 text-xs font-medium">
            <button
              id="auth-tab-signup"
              type="button"
              onClick={() => setAuthMode("signup")}
              className={`flex-1 cursor-pointer rounded-full py-2 transition ${
                authMode === "signup" ? "bg-[#1A1E21] text-[#F6F4EF]" : "text-[var(--ink-secondary)]"
              }`}
            >
              14일 무료체험 시작
            </button>
            <button
              id="auth-tab-login"
              type="button"
              onClick={() => setAuthMode("login")}
              className={`flex-1 cursor-pointer rounded-full py-2 transition ${
                authMode === "login" ? "bg-[#1A1E21] text-[#F6F4EF]" : "text-[var(--ink-secondary)]"
              }`}
            >
              기존 계정 로그인
            </button>
          </div>

          <h1 className="font-editorial mt-6 text-2xl font-medium">
            {authMode === "signup" ? "카드 등록 없이 바로 시작하세요" : "원장님 리모컨 로그인"}
          </h1>
          <p className="mt-1.5 text-xs text-[var(--ink-secondary)]">
            {authMode === "signup"
              ? "가입 즉시 Clinic 전 기능 14일 무료체험과 1층 대기실 존이 생성됩니다."
              : "연동된 대기실·상담실 키오스크를 스마트폰에서 원격 제어합니다."}
          </p>

          <form onSubmit={handleAuthSubmit} className="mt-6 space-y-3.5">
            {authMode === "signup" && (
              <>
                <div>
                  <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">
                    병원 / 상담센터 이름
                  </label>
                  <input
                    id="input-clinic-name"
                    type="text"
                    required
                    placeholder="예: 마음결 심리상담센터"
                    value={clinicName}
                    onChange={(e) => setClinicName(e.target.value)}
                    className="w-full rounded-xl border border-[var(--border-hairline)] bg-white px-3.5 py-2.5 text-sm outline-none focus:border-[#264653]"
                  />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">
                      담당자 이름
                    </label>
                    <input
                      id="input-user-name"
                      type="text"
                      required
                      placeholder="김서연 원장"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      className="w-full rounded-xl border border-[var(--border-hairline)] bg-white px-3.5 py-2.5 text-sm outline-none focus:border-[#264653]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">
                      공간 유형
                    </label>
                    <select
                      value={category}
                      onChange={(e) => setCategory(e.target.value)}
                      className="w-full rounded-xl border border-[var(--border-hairline)] bg-white px-3 py-2.5 text-sm outline-none focus:border-[#264653]"
                    >
                      <option value="counseling">심리상담센터</option>
                      <option value="psychiatry">정신건강의학과</option>
                      <option value="dermatology">피부과·성형외과</option>
                      <option value="dental">치과·일반 의원</option>
                    </select>
                  </div>
                </div>
              </>
            )}

            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">이메일</label>
              <input
                id="input-email"
                type="email"
                required
                placeholder="director@clinic.kr"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-hairline)] bg-white px-3.5 py-2.5 text-sm outline-none focus:border-[#264653]"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">비밀번호</label>
              <input
                id="input-password"
                type="password"
                required
                minLength={6}
                placeholder="6자 이상 입력"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-hairline)] bg-white px-3.5 py-2.5 text-sm outline-none focus:border-[#264653]"
              />
            </div>

            {authError && (
              <p className="rounded-lg bg-[#C76F5B]/12 px-3 py-2 text-xs text-[#9C422E]">{authError}</p>
            )}

            <button
              id="auth-submit-btn"
              type="submit"
              disabled={authLoading}
              className="w-full cursor-pointer rounded-full bg-[#1A1E21] py-3 text-sm font-medium text-[#F6F4EF] transition hover:bg-[#2F363B] disabled:opacity-60"
            >
              {authLoading
                ? "처리 중..."
                : authMode === "signup"
                  ? "14일 무료체험 시작"
                  : "로그인"}
            </button>
          </form>

          <div className="mt-5 border-t border-[var(--border-hairline)] pt-5">
            <button
              id="auth-demo-btn"
              type="button"
              disabled={authLoading}
              onClick={() => void handleDemoLogin()}
              className="w-full cursor-pointer rounded-full border border-[#264653] bg-[#264653]/8 py-2.5 text-xs font-semibold text-[#264653] transition hover:bg-[#264653] hover:text-white"
            >
              가입 없이 ‘마음결 심리상담센터’ 데모 원격 리모컨 체험
            </button>
          </div>
        </main>

        <footer className="mx-auto text-center text-xs text-[var(--ink-muted)]">
          음성 녹음 권한 0% · 기존 스피커로 즉시 시작
        </footer>
      </div>
    );
  }

  const trialDaysLeft = subscription?.trial_ends_at
    ? Math.max(
        0,
        Math.ceil((new Date(subscription.trial_ends_at).getTime() - Date.now()) / (1000 * 60 * 60 * 24))
      )
    : 14;

  return (
    <div className="min-h-screen bg-[var(--bg-alabaster)] pb-16 text-[var(--ink-primary)]">
      {/* Top Bar */}
      <header className="sticky top-0 z-30 border-b border-[var(--border-hairline)] bg-[#F6F4EF]/92 backdrop-blur-md">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-5 py-3.5">
          <div className="flex items-center gap-3">
            <Link href="/" className="font-editorial text-lg font-semibold">
              CloudMask
            </Link>
            <span className="hidden text-xs text-[var(--ink-muted)] sm:inline">
              / {clinic?.name || session.clinic_name}
            </span>
          </div>

          <div className="flex items-center gap-2.5">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[#FBF9F5] px-3 py-1 text-[11px] text-[var(--ink-secondary)]">
              <Wifi className="h-3 w-3 text-[#264653]" />
              {wsConnected ? "실시간 WS 연결" : "실시간 동기화"}
            </span>
            <Link
              href="/kiosk"
              target="_blank"
              className="hidden rounded-full border border-[var(--border-hairline)] px-3 py-1.5 text-xs font-medium hover:bg-[#ECE8DF] sm:inline-flex"
            >
              키오스크 새 창 ↗
            </Link>
            <button
              type="button"
              onClick={handleLogout}
              aria-label="로그아웃"
              className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-[var(--border-hairline)] text-[var(--ink-secondary)] hover:bg-[#ECE8DF]"
            >
              <LogOut className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Mobile-friendly Tabs */}
        <div className="mx-auto flex max-w-5xl gap-1 overflow-x-auto px-5 pb-2.5">
          {(
            [
              { id: "remote", label: "원격 리모컨", icon: Radio },
              { id: "schedules", label: "자동 스케줄", icon: CalendarClock },
              { id: "branding", label: "안심 디스플레이", icon: Palette },
              { id: "billing", label: "구독 · 결제", icon: CreditCard },
            ] as const
          ).map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              id={`tab-${id}`}
              type="button"
              onClick={() => setTab(id)}
              className={`inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-medium transition ${
                tab === id
                  ? "bg-[#1A1E21] text-[#F6F4EF]"
                  : "text-[var(--ink-secondary)] hover:bg-[#EAE6DD]"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </button>
          ))}
        </div>
      </header>

      {/* Toast Notification */}
      {toast && (
        <div className="fixed bottom-5 left-1/2 z-50 -translate-x-1/2 rounded-full bg-[#1A1E21] px-5 py-2.5 text-xs font-medium text-[#F6F4EF] shadow-lg">
          {toast}
        </div>
      )}

      <main className="mx-auto max-w-5xl px-5 pt-7">
        {/* Trial Banner */}
        {subscription?.plan_tier === "trial" && (
          <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#264653]/20 bg-[#EBF1F3] px-4 py-3 text-xs text-[#1E3944]">
            <span>
              <strong>Clinic 14일 무료체험 중</strong> ({trialDaysLeft}일 남음) · 최대 5개 존, 원격 제어,
              자동 스케줄, 병원 로고 커스텀 모두 사용 가능
            </span>
            <button
              type="button"
              onClick={() => setTab("billing")}
              className="cursor-pointer font-semibold underline underline-offset-4"
            >
              요금제 보기 →
            </button>
          </div>
        )}

        {/* TAB 1: REMOTE CONTROL */}
        {tab === "remote" && (
          <div className="space-y-6">
            {/* Quick 6-Digit Kiosk Pairing Bar */}
            <form
              onSubmit={handlePairKiosk}
              className="rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] p-5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold">대기실 태블릿 6자리 코드 페어링</h2>
                  <p className="mt-0.5 text-xs text-[var(--ink-secondary)]">
                    대기실 태블릿에서 <code className="font-mono">/kiosk</code>를 열고 화면에 뜬 6자리 코드를
                    입력하세요.
                  </p>
                </div>
                <Link
                  href="/kiosk"
                  target="_blank"
                  className="text-xs font-medium text-[#264653] underline underline-offset-4"
                >
                  키오스크 화면 열기 ↗
                </Link>
              </div>

              <div className="mt-4 grid gap-2.5 sm:grid-cols-[1fr_1fr_auto]">
                <select
                  id="pair-zone-select"
                  value={pairTargetZoneId}
                  onChange={(e) => setPairTargetZoneId(e.target.value)}
                  className="rounded-xl border border-[var(--border-hairline)] bg-white px-3 py-2.5 text-sm outline-none focus:border-[#264653]"
                >
                  {zones.map((z) => (
                    <option key={z.id} value={z.id}>
                      {z.name} {z.paired ? "(연동됨)" : "(미연동)"}
                    </option>
                  ))}
                </select>
                <input
                  id="pair-code-input"
                  type="text"
                  maxLength={7}
                  placeholder="6자리 코드 (예: 482910)"
                  value={pairCodeInput}
                  onChange={(e) => setPairCodeInput(e.target.value.replace(/[^\d]/g, "").slice(0, 6))}
                  className="rounded-xl border border-[var(--border-hairline)] bg-white px-3.5 py-2.5 font-mono text-sm tracking-widest outline-none focus:border-[#264653]"
                />
                <button
                  id="pair-submit-btn"
                  type="submit"
                  className="inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-[#264653] px-5 py-2.5 text-sm font-medium text-[#F6F4EF] transition hover:bg-[#1D3640]"
                >
                  <Link2 className="h-4 w-4" />
                  즉시 연결
                </button>
              </div>
            </form>

            {/* Zone Remote Control Cards */}
            <div className="grid gap-5 md:grid-cols-2">
              {zones.map((z) => (
                <section
                  key={z.id}
                  className="rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] p-6"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <h3 className="font-editorial text-xl font-medium">{z.name}</h3>
                      <div className="mt-1 flex items-center gap-2 text-xs text-[var(--ink-muted)]">
                        <span
                          className={`inline-block h-2 w-2 rounded-full ${
                            z.device_online
                              ? "bg-[#2E7D5B]"
                              : z.paired
                                ? "bg-[#C28D49]"
                                : "bg-[#B5BDC2]"
                          }`}
                        />
                        <span>
                          {z.device_online
                            ? "태블릿 온라인 · 실시간 제어 중"
                            : z.paired
                              ? "페어링됨 (태블릿 대기 중)"
                              : "미연동 존"}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void sendZonePatch(z.id, { is_playing: !z.is_playing })}
                        className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium transition ${
                          z.is_playing
                            ? "bg-[#1A1E21] text-[#F6F4EF]"
                            : "border border-[var(--border-hairline)] bg-white text-[var(--ink-primary)]"
                        }`}
                      >
                        {z.is_playing ? (
                          <>
                            <Pause className="h-3 w-3" /> 보호 중
                          </>
                        ) : (
                          <>
                            <Play className="h-3 w-3 fill-current" /> 일시정지
                          </>
                        )}
                      </button>
                      {z.paired && (
                        <button
                          type="button"
                          onClick={() => void handleUnpairKiosk(z.id)}
                          title="태블릿 연결 해제"
                          className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-[var(--border-hairline)] text-[var(--ink-muted)] hover:text-[#9C422E]"
                        >
                          <Unlink className="h-3.5 w-3.5" />
                        </button>
                      )}
                      {zones.length > 1 && (
                        <button
                          type="button"
                          onClick={() => void handleDeleteZone(z.id)}
                          title="존 삭제"
                          className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-[var(--border-hairline)] text-[var(--ink-muted)] hover:text-[#9C422E]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* 4-Space 1-Tap Switcher */}
                  <div className="mt-5 grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {SPACE_ORDER.map((mode) => {
                      const active = z.space_mode === mode;
                      return (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => void sendZonePatch(z.id, { space_mode: mode })}
                          className={`cursor-pointer rounded-xl border px-2.5 py-2.5 text-left transition ${
                            active
                              ? "border-[#264653] bg-[#264653] text-[#F6F4EF]"
                              : "border-[var(--border-hairline)] bg-[#F4F1EA] text-[var(--ink-primary)] hover:bg-[#EAE5DC]"
                          }`}
                        >
                          <div className="text-xs font-semibold">{SPACE_SPECS[mode].labelKo}</div>
                          <div className={`text-[10px] ${active ? "text-white/70" : "text-[var(--ink-muted)]"}`}>
                            {SPACE_SPECS[mode].labelEn}
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {/* Acoustic Sliders */}
                  <div className="mt-5 space-y-3.5">
                    <div>
                      <div className="mb-1 flex justify-between text-xs text-[var(--ink-secondary)]">
                        <span>말소리 마스킹 강도</span>
                        <span className="font-mono">{z.masking_level}%</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        value={z.masking_level}
                        onChange={(e) =>
                          void sendZonePatch(z.id, { masking_level: Number(e.target.value) })
                        }
                        className="cm-slider"
                      />
                    </div>

                    <div>
                      <div className="mb-1 flex justify-between text-xs text-[var(--ink-secondary)]">
                        <span>생성형 피아노 밀도</span>
                        <span className="font-mono">{z.piano_density}%</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        value={z.piano_density}
                        onChange={(e) =>
                          void sendZonePatch(z.id, { piano_density: Number(e.target.value) })
                        }
                        className="cm-slider"
                      />
                    </div>

                    <div>
                      <div className="mb-1 flex justify-between text-xs text-[var(--ink-secondary)]">
                        <span>마스터 볼륨</span>
                        <span className="font-mono">{z.master_volume}%</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        value={z.master_volume}
                        onChange={(e) =>
                          void sendZonePatch(z.id, { master_volume: Number(e.target.value) })
                        }
                        className="cm-slider"
                      />
                    </div>
                  </div>

                  {/* Theme Override & Optional Local FFT */}
                  <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hairline)] pt-4">
                    <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[#F2EFE8] p-0.5 text-[11px]">
                      {(
                        [
                          { id: "auto", label: "자동" },
                          { id: "light", label: "라이트" },
                          { id: "dark", label: "다크" },
                        ] as Array<{ id: ThemeOverride; label: string }>
                      ).map((tOpt) => (
                        <button
                          key={tOpt.id}
                          type="button"
                          onClick={() => void sendZonePatch(z.id, { theme_override: tOpt.id })}
                          className={`cursor-pointer rounded-md px-2.5 py-1 font-medium transition ${
                            z.theme_override === tOpt.id
                              ? "bg-[#1A1E21] text-[#F6F4EF]"
                              : "text-[var(--ink-secondary)]"
                          }`}
                        >
                          {tOpt.label}
                        </button>
                      ))}
                    </div>

                    <button
                      type="button"
                      onClick={() => void sendZonePatch(z.id, { fft_enabled: !z.fft_enabled })}
                      className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] font-medium transition ${
                        z.fft_enabled
                          ? "border-[#264653] bg-[#264653] text-white"
                          : "border-[var(--border-hairline)] bg-white text-[var(--ink-secondary)]"
                      }`}
                    >
                      {z.fft_enabled ? <Mic className="h-3 w-3" /> : <MicOff className="h-3 w-3" />}
                      로컬 FFT {z.fft_enabled ? "ON" : "OFF (기본)"}
                    </button>
                  </div>
                </section>
              ))}
            </div>

            {/* Add Zone Form */}
            <form
              onSubmit={handleCreateZone}
              className="flex flex-wrap items-center gap-3 rounded-2xl border border-dashed border-[#1A1E21]/20 bg-[#FBF9F5]/70 p-4"
            >
              <input
                id="new-zone-name"
                type="text"
                placeholder="새 공간 이름 (예: 2번 상담실 복도)"
                value={newZoneName}
                onChange={(e) => setNewZoneName(e.target.value)}
                className="min-w-[200px] flex-1 rounded-xl border border-[var(--border-hairline)] bg-white px-3.5 py-2 text-sm outline-none focus:border-[#264653]"
              />
              <select
                value={newZoneMode}
                onChange={(e) => setNewZoneMode(e.target.value as SpaceMode)}
                className="rounded-xl border border-[var(--border-hairline)] bg-white px-3 py-2 text-sm outline-none"
              >
                {SPACE_ORDER.map((m) => (
                  <option key={m} value={m}>
                    {SPACE_SPECS[m].labelKo} ({SPACE_SPECS[m].useCaseKo})
                  </option>
                ))}
              </select>
              <button
                id="add-zone-btn"
                type="submit"
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-[#1A1E21] px-4 py-2 text-sm font-medium text-[#F6F4EF] hover:bg-[#2F363B]"
              >
                <Plus className="h-4 w-4" />존 추가 ({zones.length}/{subscription?.max_zones ?? 1})
              </button>
            </form>
          </div>
        )}

        {/* TAB 2: SCHEDULES */}
        {tab === "schedules" && (
          <div className="space-y-6">
            <form
              onSubmit={handleAddSchedule}
              className="rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] p-6"
            >
              <h2 className="font-editorial text-xl font-medium">영업시간 자동 모드 스케줄러</h2>
              <p className="mt-1 text-xs text-[var(--ink-secondary)]">
                개원 시간엔 파란하늘, 진료 피크 시간엔 구름·협곡으로 자동 전환되며 오프라인 상태에서도 태블릿이
                자체 실행합니다.
              </p>

              <div className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <label className="mb-1 block text-xs text-[var(--ink-muted)]">대상 존</label>
                  <select
                    value={schedZoneId}
                    onChange={(e) => setSchedZoneId(e.target.value)}
                    className="w-full rounded-xl border border-[var(--border-hairline)] bg-white px-3 py-2 text-sm"
                  >
                    {zones.map((z) => (
                      <option key={z.id} value={z.id}>
                        {z.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="mb-1 block text-xs text-[var(--ink-muted)]">전환 시각</label>
                  <input
                    type="time"
                    value={schedTime}
                    onChange={(e) => setSchedTime(e.target.value)}
                    className="w-full rounded-xl border border-[var(--border-hairline)] bg-white px-3 py-2 text-sm"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-xs text-[var(--ink-muted)]">공간 모드</label>
                  <select
                    value={schedMode}
                    onChange={(e) => setSchedMode(e.target.value as SpaceMode)}
                    className="w-full rounded-xl border border-[var(--border-hairline)] bg-white px-3 py-2 text-sm"
                  >
                    {SPACE_ORDER.map((m) => (
                      <option key={m} value={m}>
                        {SPACE_SPECS[m].labelKo}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="mb-1 block text-xs text-[var(--ink-muted)]">
                    마스킹 {schedMasking}% · 피아노 {schedPiano}%
                  </label>
                  <div className="flex items-center gap-2 pt-2">
                    <input
                      type="range"
                      min={0}
                      max={100}
                      value={schedMasking}
                      onChange={(e) => setSchedMasking(Number(e.target.value))}
                      className="cm-slider"
                    />
                    <input
                      type="range"
                      min={0}
                      max={100}
                      value={schedPiano}
                      onChange={(e) => setSchedPiano(Number(e.target.value))}
                      className="cm-slider"
                    />
                  </div>
                </div>
              </div>

              <div className="mt-4 flex flex-wrap items-center justify-between gap-4">
                <div className="flex flex-wrap gap-1.5">
                  {DAY_LABELS.map((d) => {
                    const checked = schedDays.includes(d.num);
                    return (
                      <button
                        key={d.num}
                        type="button"
                        onClick={() =>
                          setSchedDays((prev) =>
                            checked ? prev.filter((x) => x !== d.num) : [...prev, d.num].sort()
                          )
                        }
                        className={`h-8 w-8 cursor-pointer rounded-full text-xs font-medium ${
                          checked
                            ? "bg-[#264653] text-white"
                            : "border border-[var(--border-hairline)] bg-white text-[var(--ink-secondary)]"
                        }`}
                      >
                        {d.label}
                      </button>
                    );
                  })}
                </div>

                <button
                  type="submit"
                  className="cursor-pointer rounded-full bg-[#1A1E21] px-5 py-2 text-xs font-medium text-[#F6F4EF] hover:bg-[#2F363B]"
                >
                  스케줄 추가
                </button>
              </div>
            </form>

            <div className="space-y-3">
              {zones.map((z) => (
                <div
                  key={z.id}
                  className="rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] p-5"
                >
                  <h3 className="text-sm font-semibold">{z.name}</h3>
                  {z.schedules.length === 0 ? (
                    <p className="mt-2 text-xs text-[var(--ink-muted)]">등록된 스케줄이 없습니다.</p>
                  ) : (
                    <ul className="mt-3 divide-y divide-[var(--border-hairline)]">
                      {z.schedules.map((s) => (
                        <li key={s.id} className="flex items-center justify-between py-2.5 text-sm">
                          <div className="flex flex-wrap items-center gap-3">
                            <span className="font-mono font-semibold">{s.start_time}</span>
                            <span className="rounded-full bg-[#EFECE5] px-2.5 py-0.5 text-xs font-medium">
                              {SPACE_SPECS[s.space_mode].labelKo}
                            </span>
                            <span className="text-xs text-[var(--ink-muted)]">
                              {s.days_of_week
                                .map((d) => DAY_LABELS.find((x) => x.num === d)?.label)
                                .join("·")}
                            </span>
                            <span className="font-mono text-xs text-[var(--ink-muted)]">
                              M {s.masking_level}% / P {s.piano_density}%
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => void handleDeleteSchedule(z.id, s.id)}
                            className="cursor-pointer text-[var(--ink-muted)] hover:text-[#9C422E]"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* TAB 3: CLINIC BRANDING & VISIBLE PRIVACY DISPLAY */}
        {tab === "branding" && (
          <form
            onSubmit={handleSaveBranding}
            className="max-w-2xl rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] p-6"
          >
            <h2 className="font-editorial text-xl font-medium">안심 디스플레이 브랜딩 설정</h2>
            <p className="mt-1 text-xs text-[var(--ink-secondary)]">
              대기실 태블릿 상단에 표시되는 병원 로고와 하단 프라이버시 안심 문구를 설정합니다.
            </p>

            <div className="mt-6 space-y-4">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]">
                  병원 로고 이미지 (Clinic 플랜 · 2MB 이하 PNG/SVG/JPG)
                </label>
                <div className="flex items-center gap-4">
                  {clinic?.logo_url ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={`${getApiBaseUrl()}${clinic.logo_url}`}
                      alt="병원 로고"
                      className="h-12 max-w-[140px] rounded border border-[var(--border-hairline)] bg-white p-1.5 object-contain"
                    />
                  ) : (
                    <div className="flex h-12 w-28 items-center justify-center rounded border border-dashed border-[var(--border-hairline)] text-[11px] text-[var(--ink-muted)]">
                      로고 없음
                    </div>
                  )}
                  <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-white px-4 py-2 text-xs font-medium hover:bg-[#ECE8DF]">
                    <Upload className="h-3.5 w-3.5" />
                    로고 파일 선택
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/svg+xml"
                      onChange={handleLogoUpload}
                      className="hidden"
                    />
                  </label>
                </div>
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">
                  대기실 표시 병원/센터명
                </label>
                <input
                  type="text"
                  value={brandName}
                  onChange={(e) => setBrandName(e.target.value)}
                  className="w-full rounded-xl border border-[var(--border-hairline)] bg-white px-3.5 py-2.5 text-sm outline-none focus:border-[#264653]"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">
                  하단 프라이버시 안심 배지 문구
                </label>
                <input
                  type="text"
                  value={brandNotice}
                  onChange={(e) => setBrandNotice(e.target.value)}
                  className="w-full rounded-xl border border-[var(--border-hairline)] bg-white px-3.5 py-2.5 text-sm outline-none focus:border-[#264653]"
                />
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]">
                  기본 인테리어 조명 테마
                </label>
                <div className="grid grid-cols-3 gap-2 text-xs">
                  {(
                    [
                      { id: "auto", label: "4공간 자동 연동" },
                      { id: "light", label: "라이트 고정 (밝은 병원)" },
                      { id: "dark", label: "다크 고정 (은은한 상담실)" },
                    ] as Array<{ id: ThemeOverride; label: string }>
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setBrandTheme(opt.id)}
                      className={`cursor-pointer rounded-xl border px-3 py-2.5 font-medium transition ${
                        brandTheme === opt.id
                          ? "border-[#1A1E21] bg-[#1A1E21] text-[#F6F4EF]"
                          : "border-[var(--border-hairline)] bg-white text-[var(--ink-secondary)]"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="mt-6 flex items-center justify-between border-t border-[var(--border-hairline)] pt-5">
              <span className="inline-flex items-center gap-1.5 text-xs text-[var(--ink-muted)]">
                <ShieldCheck className="h-4 w-4 text-[#264653]" />
                저장 즉시 연결된 대기실 화면에 반영됩니다.
              </span>
              <button
                type="submit"
                className="cursor-pointer rounded-full bg-[#264653] px-5 py-2.5 text-xs font-medium text-[#F6F4EF] hover:bg-[#1D3640]"
              >
                브랜딩 저장
              </button>
            </div>
          </form>
        )}

        {/* TAB 4: BILLING & TOSSPAYMENTS */}
        {tab === "billing" && (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] p-6">
              <div>
                <div className="text-xs text-[var(--ink-muted)]">현재 구독 상태</div>
                <div className="font-editorial mt-1 text-2xl font-medium uppercase">
                  {subscription?.plan_tier === "trial"
                    ? `14일 무료체험 (${trialDaysLeft}일 남음)`
                    : `${subscription?.plan_tier} (${subscription?.billing_cycle === "yearly" ? "연간" : "월간"})`}
                </div>
                <p className="mt-1 text-xs text-[var(--ink-secondary)]">
                  허용 플레이어 최대 {subscription?.max_zones ?? 1}대 · 상태: {subscription?.status}
                </p>
              </div>

              <div className="inline-flex rounded-full border border-[var(--border-hairline)] bg-[#F1EEE7] p-1 text-xs font-medium">
                <button
                  type="button"
                  onClick={() => setBillingCycle("monthly")}
                  className={`cursor-pointer rounded-full px-3.5 py-1.5 ${
                    billingCycle === "monthly" ? "bg-[#1A1E21] text-[#F6F4EF]" : "text-[var(--ink-secondary)]"
                  }`}
                >
                  월간 결제
                </button>
                <button
                  type="button"
                  onClick={() => setBillingCycle("yearly")}
                  className={`cursor-pointer rounded-full px-3.5 py-1.5 ${
                    billingCycle === "yearly" ? "bg-[#1A1E21] text-[#F6F4EF]" : "text-[var(--ink-secondary)]"
                  }`}
                >
                  연간 20% 할인
                </button>
              </div>
            </div>

            <div className="grid gap-5 md:grid-cols-2">
              <div className="rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] p-6">
                <div className="text-xs font-medium text-[var(--ink-muted)] uppercase">Solo</div>
                <div className="font-editorial mt-2 text-3xl font-semibold">
                  {billingCycle === "yearly" ? "23,200원" : "29,000원"}
                  <span className="ml-1 text-sm font-normal text-[var(--ink-muted)]">/ 월</span>
                </div>
                <ul className="mt-4 space-y-2 text-xs text-[var(--ink-secondary)]">
                  <li className="flex items-center gap-2">
                    <Check className="h-3.5 w-3.5 text-[#264653]" /> 플레이어 1대 · 4공간 + 피아노 엔진
                  </li>
                  <li className="flex items-center gap-2">
                    <Check className="h-3.5 w-3.5 text-[#264653]" /> 오프라인 PWA · QR 리모컨
                  </li>
                </ul>
                <button
                  type="button"
                  onClick={() => void handleSubscribeToss("solo")}
                  className="mt-6 w-full cursor-pointer rounded-full border border-[#1A1E21] py-2.5 text-xs font-medium hover:bg-[#1A1E21] hover:text-[#F6F4EF]"
                >
                  토스페이먼츠(테스트)로 Solo 구독 시작
                </button>
              </div>

              <div className="rounded-2xl border border-[#1A1E21] bg-[#191E22] p-6 text-[#F2EFE8]">
                <div className="text-xs font-medium text-[#9FB4BF] uppercase">Clinic</div>
                <div className="font-editorial mt-2 text-3xl font-semibold">
                  {billingCycle === "yearly" ? "63,200원" : "79,000원"}
                  <span className="ml-1 text-sm font-normal text-[#9AA5AC]">/ 월</span>
                </div>
                <ul className="mt-4 space-y-2 text-xs text-[#CED6DB]">
                  <li className="flex items-center gap-2">
                    <Check className="h-3.5 w-3.5 text-[#88B4C4]" /> 최대 5대 멀티존 · 원격 리모컨
                  </li>
                  <li className="flex items-center gap-2">
                    <Check className="h-3.5 w-3.5 text-[#88B4C4]" /> 병원 로고 커스텀 · 자동 스케줄 · 로컬 FFT
                  </li>
                </ul>
                <button
                  type="button"
                  onClick={() => void handleSubscribeToss("clinic")}
                  className="mt-6 w-full cursor-pointer rounded-full bg-[#F6F4EF] py-2.5 text-xs font-semibold text-[#191E22] hover:bg-[#E4E0D7]"
                >
                  토스페이먼츠(테스트)로 Clinic 구독 시작
                </button>
              </div>
            </div>

            {payments.length > 0 && (
              <div className="rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] p-6">
                <h3 className="text-sm font-semibold">결제 내역</h3>
                <ul className="mt-3 divide-y divide-[var(--border-hairline)] text-xs">
                  {payments.map((p) => (
                    <li key={p.id} className="flex items-center justify-between py-2.5">
                      <div>
                        <span className="font-semibold uppercase">{p.plan_tier}</span>
                        <span className="ml-2 text-[var(--ink-muted)]">({p.order_id})</span>
                      </div>
                      <div className="font-mono font-medium">
                        {p.amount_krw.toLocaleString("ko-KR")}원 · {p.status}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </main>
    </div>
  );
}

export default function AdminAppPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-[var(--bg-alabaster)] text-sm text-[var(--ink-muted)]">
          리모컨 대시보드를 불러오는 중입니다...
        </div>
      }
    >
      <AdminDashboardInner />
    </Suspense>
  );
}
