#!/usr/bin/env python3
"""CloudMask Room Calibration AI — deterministic Playwright E2E suite (standalone).

Covers docs/ROOM_CALIBRATION_AI_DESIGN.md §2.2 / §7.1 / §7.2 / §8 C7 #1–#5 plus the Step 4 Critic
regressions (kiosk WS drop releases the mic immediately, remote drop releases the mic immediately,
mic never opens before the staff tap).

Usage:
    python3 frontend/tests/e2e_calibration.py \
        --frontend-url http://127.0.0.1:3000 --backend-url http://127.0.0.1:8000 \
        --db-path backend/cloudmask.db [--headed] [--slowmo MS] [--timeout MS]

Scenarios
  S1  Zero-overhead & zero-mic on '/' and on an uncalibrated, paired '/kiosk' (default seal copy),
      with service workers ALLOWED (sw.js must not precache /ml/, /worklets/ or calibration chunks)
      and every scanned /_next/static chunk required to download non-empty.
  S2  Remote → kiosk 1-tap staff approval: banner without mic + decline; approve → mic live →
      remote page closed → mic released ≤ 4 s, banner fully removed, masker playback restored
      (real WebAudio output > -60 dBFS); approve again → the kiosk WebSocket is severed through
      Playwright's route_web_socket (deterministic, no offline emulation) → mic released ≤ 4 s,
      banner removed, /app shows "kiosk disconnected", playback restored, kiosk socket reconnects.
      Every mic-release check first proves a live track + running banner existed (no vacuous pass).
  S3  Profile persistence, seal variants, report, 1-tap toggle, 1-tap rollback, reset.
  S4  Solo tier: Mode B locked in the UI, privacy grade filtered, upgrade CTA → Billing,
      WS CALIBRATION_START(dual) answered with COMMAND_ERROR code=plan_forbidden.
  S5  Expired plan: start locked + PUT 403, saved profile still applied, toggle/report/reset still work.
  S6  Offline PWA: calibrated seal + cached 6-band profile survive an OFFLINE reload of /kiosk.

Every run signs up fresh `cal-e2e-<uuid>@example.com` accounts, so runs are isolated and repeatable.

Console policy: any `console.error` that is not expected network/offline noise (net::ERR_*, failed
resource loads, WebSocket connection failures, intentional 401/403) fails the scenario.

Exit status: 0 only if every assertion passed; 1 on ANY assertion failure (even when another scenario
also had a setup error); 2 only when no assertion failed but setup errors occurred (Playwright
missing, browser launch failure, servers unreachable, --db-path missing for S5, backend setup calls
failing). Requires Playwright for Python >= 1.48 (BrowserContext.route_web_socket).
"""

from __future__ import annotations

import argparse
import json
import re
import sqlite3
import sys
import time
import traceback
import urllib.error
import urllib.request
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

try:
    from playwright.sync_api import (
        Browser,
        BrowserContext,
        ConsoleMessage,
        Error as PlaywrightError,
        Page,
        TimeoutError as PlaywrightTimeoutError,
        expect,
        sync_playwright,
    )
except ImportError:  # pragma: no cover - environment check
    sys.stderr.write(
        "[cal-e2e] Playwright for Python is not installed.\n"
        "          pip install playwright && python3 -m playwright install chromium\n"
    )
    sys.exit(2)


# Korean labels / em-dashes in diagnostics must never crash an ASCII-only CI console.
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(errors="backslashreplace")  # type: ignore[attr-defined]
    except (AttributeError, ValueError):
        pass


# --------------------------------------------------------------------------------------------
# Copy / selectors (frontend/messages/ko.json, KioskCalibrationUi.tsx, CalibrationWizard.tsx)
# --------------------------------------------------------------------------------------------

API = "/api/v1"
SESSION_KEY = "cloudmask_admin_session"  # frontend/src/lib/session.ts
KIOSK_CACHE_KEY = "cloudmask_kiosk_cached_state"  # frontend/src/app/kiosk/page.tsx

SEAL_DEFAULT_MARK = "음성 녹음 기능 없음"
SEAL_CALIBRATED_FULL = "대화 프라이버시 음향 보호 중 · 공간 맞춤 음향 적용 · 녹음 없음"
SEAL_CALIBRATED_MARK = "공간 맞춤 음향 적용"
SEAL_UNCALIBRATED_FORBIDDEN = ("공간 맞춤", "AI", "측정", "STI", "A+")
WAITING_ROOM_FORBIDDEN = ("AI", "측정", "STI", "A+")

BANNER_TITLE = "공간 음향 최적화 요청"

BADGE_NONE = "공간 맞춤 미적용"
BADGE_APPLIED = "공간 맞춤 적용됨"
BADGE_PAUSED = "공간 맞춤 일시 꺼짐"


def badge_with_grade(grade: str) -> str:
    return f"공간 맞춤 적용됨 ({grade})"


RETRY_LABEL = "다시 시도"
CONFIRM_LABEL = "확인"
CLINIC_PLAN_HINT = "Clinic 플랜"
TIP_HIGH_REVERB = "공간 울림이 길어 피아노 잔향을 줄여 적용했어요."
ONLINE_STATUS = "태블릿 온라인"

# messages/ko.json → remote.calibration.cancelReasons.* (shown in the /app wizard [role=alert])
ALERT_KIOSK_DECLINED = "대기실 태블릿에서 보정이 취소되었습니다"
ALERT_KIOSK_DISCONNECTED = "대기실 태블릿 연결이 끊어졌습니다"
# RemoteTab.tsx expired branch: lock pill (r.planLocked) inside the disabled start button + lock hint.
PLAN_LOCK_PILL = "Clinic 플랜"
EXPIRED_LOCK_HINT = "구독이 만료되어 새 보정은 잠겨 있습니다"
KIOSK_OFFLINE_HINT = "대기실 태블릿이 오프라인이라 지금은 보정을 시작할 수 없습니다"

# Masker playback counts as "restored" when the real WebAudio destination mix is louder than this.
OUTPUT_FLOOR_DBFS = -60.0

# console.error text that is expected network / offline / intentional-auth noise. Anything else
# (React runtime errors, hydration mismatches, unhandled rejections logged as errors…) fails.
EXPECTED_CONSOLE_NOISE = (
    "net::ERR_",
    "Failed to load resource",
    "WebSocket connection to",
    "status of 403",
    "status of 401",
)

SEL_BADGE = "[data-testid=zone-calibration-badge]"
SEL_TOGGLE = "[data-testid=zone-calibration-toggle]"
SEL_START = "[data-testid=zone-calibration-start]"
SEL_REPORT_BTN = "[data-testid=zone-calibration-report]"
SEL_WIZARD = "[data-testid=calibration-wizard]"
SEL_REPORT = "[data-testid=calibration-report]"
SEL_GRADE = "[data-testid=calibration-grade]"
SEL_SEAL = "#privacy-reassurance-seal"
SEL_BANNER = "#kiosk-calibration-banner"

ML_PATH_RE = re.compile(r"^https?://[^/]+/(ml|worklets)/")
# Lazily-loaded calibration code (dev chunk names keep module paths; prod chunks are hashed and are
# additionally caught by the body markers below). KioskCalibrationUi is statically imported → legit.
CAL_CHUNK_URL_RE = re.compile(
    r"(RoomCalibrator|room[-_.]calibration|ltassProbe|preferenceTuner|stiSolver|roomAnalyzer|probeGenerator)",
    re.IGNORECASE,
)
# Strings that only exist inside the lazily-imported RoomCalibrator module.
CAL_BODY_MARKERS = ("Speaker not heard", "Leakage probe could not be analysed")
NEXT_JS_RE = re.compile(r"^https?://[^/]+/_next/static/.+\.js(\?.*)?$")
# frontend/public/sw.js install handler: precacheEach(PAGE_CACHE, PAGE_URLS) etc.
SW_URL_LIST_RE = re.compile(r"const\s+([A-Z_]+_URLS)\s*=\s*\[(.*?)\];", re.DOTALL)
SW_PRECACHE_CALL_RE = re.compile(r"precacheEach\(\s*\w+\s*,\s*([A-Z_]+_URLS)\s*\)")  # not the `(cacheName, urls)` def
SW_FORBIDDEN_PRECACHE = ("/ml/", "/worklets/", "/_next/static")

ARTIFACT_DIR = Path(__file__).resolve().parent / "e2e_artifacts"

# Counts getUserMedia() calls, keeps every returned stream (to prove tracks really reach 'ended'),
# records AudioWorklet modules, Worker constructions and every WebSocket the page opens, and taps the
# real WebAudio output: every AudioNode connected to ctx.destination is ALSO fed into one hidden
# AnalyserNode per AudioContext (window.__audioAnalysers) so window.__maxOutputDbfs() can prove that
# audible playback really came back (RMS in dBFS, -120 when silent / every context suspended).
GUM_COUNTER_SCRIPT = """
(() => {
  window.__gumCalls = 0;
  window.__gumStreams = [];
  window.__workletModules = [];
  window.__workerUrls = [];
  window.__wsList = [];
  window.__audioAnalysers = [];
  window.__maxOutputDbfs = () => -120;
  if (typeof AudioWorklet !== 'undefined' && AudioWorklet.prototype && AudioWorklet.prototype.addModule) {
    const origAdd = AudioWorklet.prototype.addModule;
    AudioWorklet.prototype.addModule = function (url, options) {
      try { window.__workletModules.push(String(new URL(String(url), location.href))); } catch (e) {}
      return origAdd.call(this, url, options);
    };
  }
  if (typeof Worker !== 'undefined') {
    const OrigWorker = Worker;
    window.Worker = class extends OrigWorker {
      constructor(url, options) {
        try { window.__workerUrls.push(String(new URL(String(url), location.href))); } catch (e) {}
        super(url, options);
      }
    };
  }
  if (typeof WebSocket !== 'undefined') {
    // Accessor instead of a plain assignment: Playwright's route_web_socket installs its own mock
    // class on window.WebSocket (as another init script). Whichever script runs second, the class the
    // app finally constructs is wrapped, so __wsList always sees the (mocked or real) sockets.
    const wrapWs = (Base) => class extends Base {
      constructor(url, protocols) {
        if (protocols === undefined) super(url); else super(url, protocols);
        window.__wsList.push(this);
      }
    };
    let wrappedWs = wrapWs(WebSocket);
    Object.defineProperty(window, 'WebSocket', {
      configurable: true,
      get() { return wrappedWs; },
      set(Next) { wrappedWs = (typeof Next === 'function') ? wrapWs(Next) : Next; },
    });
  }
  if (typeof AudioNode !== 'undefined' && AudioNode.prototype && AudioNode.prototype.connect) {
    const origConnect = AudioNode.prototype.connect;
    const internalNodes = new WeakSet();
    const taps = new Map();
    AudioNode.prototype.connect = function (dest, ...rest) {
      const ret = origConnect.call(this, dest, ...rest);
      try {
        const ctx = this.context;
        const offline = typeof OfflineAudioContext !== 'undefined' && ctx instanceof OfflineAudioContext;
        if (ctx && !offline && dest === ctx.destination && !internalNodes.has(this)) {
          let analyser = taps.get(ctx);
          if (!analyser) {
            analyser = ctx.createAnalyser();
            analyser.fftSize = 2048;
            internalNodes.add(analyser);
            taps.set(ctx, analyser);
            window.__audioAnalysers.push({ ctx, analyser });
          }
          origConnect.call(this, analyser);
        }
      } catch (e) {}
      return ret;
    };
    window.__maxOutputDbfs = () => {
      let best = -120;
      for (const { ctx, analyser } of window.__audioAnalysers) {
        if (ctx.state !== 'running') continue;
        const buf = new Float32Array(analyser.fftSize);
        analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        const rms = Math.sqrt(sum / buf.length);
        const db = rms > 0 ? Math.max(-120, 20 * Math.log10(rms)) : -120;
        if (db > best) best = db;
      }
      return best;
    };
  }
  const md = navigator.mediaDevices;
  if (!md || !md.getUserMedia) return;
  const orig = md.getUserMedia.bind(md);
  md.getUserMedia = (constraints) => {
    window.__gumCalls++;
    return orig(constraints).then((stream) => { window.__gumStreams.push(stream); return stream; });
  };
})();
"""


# --------------------------------------------------------------------------------------------
# Result bookkeeping (same conventions as e2e_smoke.py)
# --------------------------------------------------------------------------------------------


@dataclass
class ScenarioResult:
    name: str
    passed: List[str] = field(default_factory=list)
    failed: List[str] = field(default_factory=list)
    notes: List[str] = field(default_factory=list)
    setup_error: Optional[str] = None

    @property
    def ok(self) -> bool:
        return not self.failed and self.setup_error is None


class ScenarioAbort(Exception):
    """Raised to stop a scenario after a failure that later steps depend on."""


class SetupError(Exception):
    """Environment / backend setup problem (exit status 2), not an assertion failure."""


@dataclass
class PageWatch:
    """Collects console errors / uncaught exceptions for one page."""

    label: str
    console_errors: List[str] = field(default_factory=list)
    page_errors: List[str] = field(default_factory=list)

    def attach(self, page: Page) -> "PageWatch":
        def on_console(msg: ConsoleMessage) -> None:
            if msg.type == "error":
                self.console_errors.append(msg.text)

        page.on("console", on_console)
        page.on("pageerror", lambda exc: self.page_errors.append(f"{exc}"))
        return self


def log(msg: str) -> None:
    print(f"[cal-e2e] {msg}", flush=True)


def step(result: ScenarioResult, name: str, fn: Callable[[], Optional[str]], critical: bool = True) -> None:
    """Runs one assertion step; records pass/fail. Critical failures abort the scenario."""
    t0 = time.monotonic()
    try:
        note = fn()
    except SetupError:
        raise
    except (AssertionError, PlaywrightTimeoutError, PlaywrightError) as exc:
        detail = str(exc).strip().splitlines()
        short = " | ".join(line.strip() for line in detail[:6] if line.strip()) or type(exc).__name__
        result.failed.append(f"{name}: {short}")
        log(f"  FAIL  {name} ({time.monotonic() - t0:.2f}s)\n        {short}")
        if critical:
            raise ScenarioAbort(name) from exc
        return
    result.passed.append(name)
    suffix = f" — {note}" if note else ""
    log(f"  ok    {name} ({time.monotonic() - t0:.2f}s){suffix}")


def wait_until(predicate: Callable[[], bool], timeout_s: float, interval_s: float = 0.05) -> bool:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(interval_s)
    return predicate()


def save_screenshot(page: Optional[Page], label: str) -> Optional[str]:
    if page is None or page.is_closed():
        return None
    try:
        ARTIFACT_DIR.mkdir(parents=True, exist_ok=True)
        out = ARTIFACT_DIR / f"cal_{label}_{int(time.time())}.png"
        page.screenshot(path=str(out), full_page=True)
        return str(out)
    except Exception:  # noqa: BLE001 - diagnostics only
        return None


def is_expected_console_noise(text: str) -> bool:
    return any(marker in text for marker in EXPECTED_CONSOLE_NOISE)


def finish(result: ScenarioResult, watches: List[PageWatch]) -> None:
    """Uncaught page errors AND unexpected console errors are failures.

    Only expected network / offline / intentional 401-403 noise (EXPECTED_CONSOLE_NOISE) is tolerated
    (counted in the notes); every other console.error is printed in full and fails the scenario.
    """
    errors = [f"{w.label}: {e}" for w in watches for e in w.page_errors]
    if errors:
        result.failed.append("uncaught page errors:\n      - " + "\n      - ".join(errors))
    else:
        result.passed.append("zero uncaught page errors")
    unexpected: List[str] = []
    expected = 0
    for w in watches:
        for e in w.console_errors:
            if is_expected_console_noise(e):
                expected += 1
            else:
                unexpected.append(f"{w.label}: {e[:400]}")
    if unexpected:
        result.failed.append(
            f"{len(unexpected)} unexpected console error(s):\n      - " + "\n      - ".join(unexpected)
        )
    else:
        result.passed.append("zero unexpected console errors")
    if expected:
        result.notes.append(f"{expected} expected network/offline console error(s) ignored")


# --------------------------------------------------------------------------------------------
# Backend REST helpers (stdlib only)
# --------------------------------------------------------------------------------------------


class Backend:
    def __init__(self, base_url: str) -> None:
        self.base = base_url.rstrip("/")

    def request(
        self, method: str, path: str, token: Optional[str] = None, body: Optional[dict] = None, timeout: float = 20.0
    ) -> Tuple[int, Any]:
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(f"{self.base}{path}", data=data, method=method)
        req.add_header("Accept", "application/json")
        if data is not None:
            req.add_header("Content-Type", "application/json")
        if token:
            req.add_header("Authorization", f"Bearer {token}")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310 - local URL
                raw = resp.read()
                status = resp.status
        except urllib.error.HTTPError as exc:
            raw = exc.read()
            status = exc.code
        except Exception as exc:  # noqa: BLE001
            raise SetupError(f"{method} {path}: backend unreachable ({exc!r})") from exc
        try:
            payload: Any = json.loads(raw.decode("utf-8")) if raw else None
        except ValueError:
            payload = raw.decode("utf-8", errors="replace")
        return status, payload


@dataclass
class Account:
    email: str
    token: str
    clinic_id: str
    zone_id: str
    session: Dict[str, Any]


def signup(backend: Backend, label: str) -> Account:
    email = f"cal-e2e-{label}-{uuid.uuid4().hex[:12]}@example.com"
    status, body = backend.request(
        "POST",
        f"{API}/auth/signup",
        body={
            "email": email,
            "password": "cal-e2e-password",
            "name": "E2E 원장",
            "clinic_name": f"E2E {label} 의원",
            "category": "counseling",
            "locale": "ko",
        },
    )
    if status != 201 or not isinstance(body, dict) or "access_token" not in body:
        raise SetupError(f"signup failed: HTTP {status} {body!r}")
    token = body["access_token"]
    status, zones = backend.request("GET", f"{API}/zones", token=token)
    if status != 200 or not isinstance(zones, list) or not zones:
        raise SetupError(f"GET /zones failed: HTTP {status} {zones!r}")
    session = {k: body[k] for k in ("access_token", "user_id", "email", "name", "clinic_id", "clinic_name", "plan_tier")}
    return Account(email=email, token=token, clinic_id=body["clinic_id"], zone_id=zones[0]["id"], session=session)


def iso_now(offset_s: int = 0) -> str:
    return (datetime.now(timezone.utc) + timedelta(seconds=offset_s)).strftime("%Y-%m-%dT%H:%M:%SZ")


def make_profile(
    mode: str = "single",
    sti_before: Optional[float] = None,
    sti_after: Optional[float] = None,
    tips: Optional[List[str]] = None,
    offset_s: int = 0,
) -> Dict[str, Any]:
    """Valid RoomCalibrationProfileDto (mirrors backend/tests/test_calibration.py::make_profile)."""
    return {
        "version": 1,
        "mode": mode,
        "solver_id": "dsp-sti-v1",
        "calibrated_at": iso_now(offset_s),
        "eq_bands": [
            {"freq": 200, "q": 1.0, "gain_db": -1.2},
            {"freq": 360, "q": 1.2, "gain_db": -3.4},
            {"freq": 650, "q": 1.2, "gain_db": 0.8},
            {"freq": 1150, "q": 1.3, "gain_db": 1.6},
            {"freq": 2000, "q": 1.3, "gain_db": -2.1},
            {"freq": 3200, "q": 1.1, "gain_db": -1.5},
        ],
        "masker_offsets": {
            "ceiling_hz_delta": 220,
            "tilt_db_delta": 0.4,
            "body_peak_db_delta": 0.6,
            "texture_rel_db_delta": 0.8,
        },
        "piano_reverb": {"wet_scale": 0.72, "rt60_scale": 0.82},
        "preference_axes": {"masking": 0.0, "warmth": 0.0, "piano": 0.0},
        "recommended": {"space_mode": "canyon", "masking_level": 72, "piano_density": 50, "master_volume": 68},
        "diagnostics": {
            "room_rt60_sec": 0.96,
            "delay_ms": 142.0,
            "is_bluetooth": True,
            "thd_percent": 2.4,
            "safe_max_volume": 85,
            "speaker_class": "standard_bt",
            "leakage_type": None,
            "estimated_sti_before": sti_before,
            "estimated_sti_after": sti_after,
            "privacy_grade": None,  # server derives it from estimated_sti_after
            "tips": list(tips or []),
        },
    }


def put_profile(backend: Backend, acct: Account, profile: Dict[str, Any]) -> Tuple[int, Any]:
    return backend.request(
        "PUT",
        f"{API}/zones/{acct.zone_id}/calibration",
        token=acct.token,
        body={"profile": profile, "apply_recommended": False},
    )


def put_profile_ok(backend: Backend, acct: Account, profile: Dict[str, Any]) -> Dict[str, Any]:
    status, body = put_profile(backend, acct, profile)
    assert status == 200, f"PUT calibration expected 200, got {status}: {body!r}"
    assert isinstance(body, dict) and body.get("calibration_enabled") is True, f"unexpected zone: {body!r}"
    return body


def get_zone(backend: Backend, acct: Account) -> Dict[str, Any]:
    status, zones = backend.request("GET", f"{API}/zones", token=acct.token)
    assert status == 200 and isinstance(zones, list), f"GET /zones -> {status} {zones!r}"
    return next(z for z in zones if z["id"] == acct.zone_id)


def get_subscription(backend: Backend, acct: Account) -> Dict[str, Any]:
    status, sub = backend.request("GET", f"{API}/billing/subscription", token=acct.token)
    assert status == 200 and isinstance(sub, dict), f"GET /billing/subscription -> {status} {sub!r}"
    return sub


# --------------------------------------------------------------------------------------------
# Browser helpers
# --------------------------------------------------------------------------------------------


def gum_calls(page: Page) -> int:
    return int(page.evaluate("() => window.__gumCalls ?? -1"))


def gum_track_states(page: Page) -> List[str]:
    """readyState of every track of every stream getUserMedia() ever returned on this page."""
    return list(
        page.evaluate("() => (window.__gumStreams || []).flatMap(s => s.getTracks().map(t => t.readyState))")
    )


def kiosk_ws_states(page: Page) -> List[int]:
    return list(
        page.evaluate(
            "() => (window.__wsList || []).filter(w => String(w.url).includes('/ws/kiosk')).map(w => w.readyState)"
        )
    )


def all_tracks_ended(page: Page) -> bool:
    states = gum_track_states(page)
    return bool(states) and all(s == "ended" for s in states)


def banner_phases(page: Page) -> List[str]:
    """data-phase of every kiosk calibration banner in the DOM ('ended' = 8 s self-failure notice)."""
    return list(
        page.evaluate(
            "() => Array.from(document.querySelectorAll('#kiosk-calibration-banner'))"
            ".map(b => b.getAttribute('data-phase') || '')"
        )
    )


def max_output_dbfs(page: Page) -> float:
    """RMS (dBFS) of the real WebAudio destination mix; -120 when silent / contexts suspended."""
    return float(
        page.evaluate("() => (typeof window.__maxOutputDbfs === 'function' ? window.__maxOutputDbfs() : -120)")
    )


def assert_playback_restored(page: Page, where: str, timeout_s: float = 5.0) -> str:
    """Previous masker playback must be audible again (> OUTPUT_FLOOR_DBFS) after a calibration abort."""
    last = [-120.0]

    def audible() -> bool:
        last[0] = max_output_dbfs(page)
        return last[0] > OUTPUT_FLOOR_DBFS

    ok = wait_until(audible, timeout_s, 0.1)
    ctx_states = page.evaluate("() => (window.__audioAnalysers || []).map(x => x.ctx.state)")
    assert ok, (
        f"{where}: masker playback not restored within {timeout_s:.0f}s: output {last[0]:.1f} dBFS "
        f"(needs > {OUTPUT_FLOOR_DBFS:.0f}); tapped AudioContext states={ctx_states}"
    )
    return f"WebAudio output {last[0]:.1f} dBFS (> {OUTPUT_FLOOR_DBFS:.0f}), contexts {ctx_states}"


class KioskWsTap:
    """Pass-through `route_web_socket` for the kiosk's /ws/kiosk socket that can sever it on demand.

    `ws.connect_to_server()` forwards frames and closes transparently in both directions (no
    on_message / on_close overrides are registered). `drop()` closes the upstream (backend sees the
    kiosk leave immediately and cancels the session with `kiosk_disconnected`) AND the page side
    (useKioskSocket's onclose fires immediately → mic released → reconnect with backoff).

    Must be installed BEFORE the kiosk page opens (only sockets created afterwards are routed) and
    BEFORE GUM_COUNTER_SCRIPT is added (see Env.new_context). Route handlers only run while the sync
    API is pumping events, so wait loops must call a Playwright method per iteration.
    """

    PATTERN = "**/ws/kiosk*"

    def __init__(self) -> None:
        self.pairs: List[Tuple[Any, Any]] = []  # (page-side route, server-side route), oldest first
        self.connects = 0
        self.drops = 0

    def install(self, ctx: BrowserContext) -> None:
        route = getattr(ctx, "route_web_socket", None)
        if route is None:
            raise SetupError("Playwright >= 1.48 is required (BrowserContext.route_web_socket): pip install -U playwright")
        route(self.PATTERN, self._on_connect)

    def _on_connect(self, ws: Any) -> None:
        server = ws.connect_to_server()
        self.pairs.append((ws, server))
        self.connects += 1

    def drop(self) -> str:
        """Severs the newest (= active) kiosk socket from both sides; returns what was done."""
        assert self.pairs, "kiosk WebSocket was never routed through route_web_socket (0 connections seen)"
        ws, server = self.pairs[-1]
        self.drops += 1
        did: List[str] = []
        try:
            server.close()
            did.append("server.close()")
        except PlaywrightError as exc:
            did.append(f"server.close() raised {type(exc).__name__}")
        try:
            ws.close(code=1006, reason="e2e network drop")
            did.append("ws.close(1006)")
        except (PlaywrightError, TypeError):
            try:
                ws.close()
                did.append("ws.close()")
            except PlaywrightError as exc:
                did.append(f"ws.close() raised {type(exc).__name__}")
        return " + ".join(did)


def waiting_room_text(page: Page) -> str:
    parts: List[str] = []
    for sel in (SEL_SEAL, SEL_BANNER):
        loc = page.locator(sel)
        if loc.count():
            parts.append(loc.first.inner_text())
    return "\n".join(parts)


def assert_no_words(text: str, words: Tuple[str, ...], where: str) -> None:
    hits = [w for w in words if w in text]
    assert not hits, f"{where} must not contain {hits!r}: {text!r}"


class RequestTracker:
    """Context-level request log: also sees Worker/AudioWorklet fetches."""

    def __init__(self, ctx: BrowserContext) -> None:
        self.ml: List[str] = []
        self.cal_chunks: List[str] = []
        self.js: List[str] = []
        ctx.on("request", self._on_request)

    def _on_request(self, req: Any) -> None:
        url = req.url
        if ML_PATH_RE.match(url):
            self.ml.append(url)
        if CAL_CHUNK_URL_RE.search(url):
            self.cal_chunks.append(url)
        if NEXT_JS_RE.match(url):
            self.js.append(url)

    def reset(self) -> None:
        self.ml.clear()
        self.cal_chunks.clear()
        self.js.clear()


_BODY_CACHE: Dict[str, str] = {}


def js_with_calibration_code(urls: List[str]) -> List[str]:
    """Re-downloads the JS chunks a page loaded and flags any containing RoomCalibrator-only code.

    Never silently treats an unverifiable chunk as clean: no chunk observed, a failed download or an
    empty body raises AssertionError (a vacuous scan must not pass).
    """
    unique = sorted({u for u in urls if ".hot-update." not in u})  # dev HMR patches are not app chunks
    assert unique, "no /_next/static JS chunk was observed — the calibration-code scan would be vacuous"
    hits: List[str] = []
    broken: List[str] = []
    for url in unique:
        if url not in _BODY_CACHE:
            try:
                with urllib.request.urlopen(url, timeout=15) as resp:  # noqa: S310 - local URL
                    _BODY_CACHE[url] = resp.read().decode("utf-8", errors="replace")
            except Exception as exc:  # noqa: BLE001
                broken.append(f"{url} (download failed: {exc!r})")
                continue
        body = _BODY_CACHE[url]
        if not body.strip():
            broken.append(f"{url} (empty body)")
            continue
        if any(marker in body for marker in CAL_BODY_MARKERS):
            hits.append(url)
    assert not broken, f"{len(broken)} JS chunk(s) could not be verified: {broken[:5]}"
    return hits


def settle_service_worker(page: Page) -> str:
    """If a service worker is registered, waits until it is ready (install/precache done). Dev builds
    register none (PwaRegister is production-only) → 'none'."""
    res = page.evaluate(
        """
        async () => {
          if (!('serviceWorker' in navigator)) return 'unsupported';
          const reg = await navigator.serviceWorker.getRegistration();
          if (!reg) return 'none';
          await Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(r, 15000))]);
          return reg.active ? 'active' : reg.waiting ? 'waiting' : reg.installing ? 'installing' : 'registered';
        }
        """
    )
    if res in ("active", "waiting", "installing", "registered"):
        page.wait_for_timeout(1500)  # let the install-time precache fetches reach the request tracker
    return str(res)


def sw_precache_report(frontend: str) -> str:
    """Static proof (independent of whether a SW registers in this build): sw.js' install-time
    precache lists contain no /ml/, /worklets/, /_next/static or calibration-chunk URL."""
    try:
        with urllib.request.urlopen(f"{frontend}/sw.js", timeout=15) as resp:  # noqa: S310 - local URL
            src = resp.read().decode("utf-8", errors="replace")
    except Exception as exc:  # noqa: BLE001
        raise AssertionError(f"cannot download {frontend}/sw.js to verify its precache lists: {exc!r}") from exc
    lists = {m.group(1): m.group(2) for m in SW_URL_LIST_RE.finditer(src)}
    used = set(SW_PRECACHE_CALL_RE.findall(src))
    assert used, "sw.js has no precacheEach(<cache>, <URL list>) call — precache check would be vacuous"
    unknown = sorted(u for u in used if u not in lists)
    assert not unknown, f"sw.js precaches URL list(s) this test cannot parse: {unknown}"
    bad: List[str] = []
    for name in sorted(used):
        body = lists[name]
        bad.extend(f"{name} contains {needle!r}" for needle in SW_FORBIDDEN_PRECACHE if needle in body)
        if CAL_CHUNK_URL_RE.search(body):
            bad.append(f"{name} contains a calibration chunk URL")
    assert not bad, f"sw.js precaches heavy/calibration assets: {bad}"
    return f"sw.js precache lists {sorted(used)} are clean"


@dataclass
class Env:
    browser: Browser
    backend: Backend
    frontend: str
    backend_url: str
    timeout_ms: int
    db_path: Optional[str]

    def new_context(
        self,
        *,
        sw: bool = False,
        gum: bool = True,
        session: Optional[Dict[str, Any]] = None,
        ws_tap: Optional[KioskWsTap] = None,
    ) -> BrowserContext:
        ctx = self.browser.new_context(
            locale="ko-KR",
            viewport={"width": 1366, "height": 900},
            service_workers="allow" if sw else "block",
        )
        ctx.set_default_timeout(15000)
        if ws_tap is not None:
            # Registered BEFORE GUM_COUNTER_SCRIPT so the WebSocket class the page ends up with is
            # always visible to __wsList (the script also wraps via an accessor, belt and braces).
            try:
                ws_tap.install(ctx)
            except Exception:
                ctx.close()
                raise
        if gum:
            ctx.add_init_script(GUM_COUNTER_SCRIPT)
        if session is not None:
            ctx.add_init_script(
                "try { localStorage.setItem(%s, %s); } catch (e) {}"
                % (json.dumps(SESSION_KEY), json.dumps(json.dumps(session)))
            )
        return ctx

    @property
    def ws_base(self) -> str:
        return re.sub(r"^http", "ws", self.backend_url.rstrip("/"))


def open_paired_kiosk(env: Env, ctx: BrowserContext, acct: Account, result: ScenarioResult, watches: List[PageWatch]) -> Page:
    page = ctx.new_page()
    watches.append(PageWatch("kiosk").attach(page))
    holder: Dict[str, str] = {}

    def load_code() -> str:
        resp = page.goto(f"{env.frontend}/kiosk", wait_until="domcontentloaded", timeout=env.timeout_ms)
        assert resp is not None and resp.ok, f"HTTP {resp.status if resp else 'no response'}"
        page.wait_for_function(
            "() => { const el = document.querySelector('#kiosk-pairing-code');"
            " return !!el && (el.textContent || '').replace(/\\D/g, '').length === 6; }",
            timeout=25000,
        )
        holder["code"] = re.sub(r"\D", "", page.locator("#kiosk-pairing-code").inner_text())
        return f"pairing code {holder['code']}"

    step(result, "kiosk shows a 6-digit pairing code", load_code)

    def pair() -> str:
        for attempt in range(2):
            status, body = env.backend.request(
                "POST", f"{API}/kiosks/pair", token=acct.token, body={"pairing_code": holder["code"], "zone_id": acct.zone_id}
            )
            if status == 200:
                return f"paired to zone {acct.zone_id[:8]}…"
            if status == 429:
                raise SetupError(f"kiosk pairing rate-limited (HTTP 429): {body!r}")
            if attempt == 0 and status in (404, 410):  # code rotated under us: re-read once
                page.wait_for_timeout(500)
                holder["code"] = re.sub(r"\D", "", page.locator("#kiosk-pairing-code").inner_text())
                continue
            raise AssertionError(f"POST /kiosks/pair -> {status}: {body!r}")
        raise AssertionError("pairing failed")

    step(result, "pair kiosk via POST /kiosks/pair", pair)

    def active() -> str:
        expect(page.locator(SEL_SEAL), "active display with privacy seal").to_be_visible(timeout=20000)
        return page.locator(SEL_SEAL).inner_text().strip().splitlines()[0]

    step(result, "kiosk switches to the active display (seal visible)", active)
    return page


def open_admin(env: Env, ctx: BrowserContext, result: ScenarioResult, watches: List[PageWatch], label: str = "admin") -> Page:
    page = ctx.new_page()
    watches.append(PageWatch(label).attach(page))

    def load() -> str:
        resp = page.goto(f"{env.frontend}/app", wait_until="domcontentloaded", timeout=env.timeout_ms)
        assert resp is not None and resp.ok, f"HTTP {resp.status if resp else 'no response'}"
        expect(page.locator(SEL_BADGE), "zone card calibration badge").to_be_visible(timeout=25000)
        return page.locator(SEL_BADGE).inner_text().strip()

    step(result, f"/app dashboard loads logged in ({label})", load)
    return page


def wait_kiosk_online(page: Page) -> str:
    expect(page.get_by_text(ONLINE_STATUS).first, "zone shows tablet online").to_be_visible(timeout=20000)
    expect(page.locator(SEL_START)).to_be_enabled(timeout=10000)
    return "zone online, calibration start enabled"


def start_mode_a(page: Page) -> str:
    page.locator(SEL_START).click()
    wizard = page.locator(SEL_WIZARD)
    expect(wizard).to_be_visible(timeout=5000)
    single = page.locator("#calibration-mode-single")
    single.click()
    expect(single).to_have_attribute("aria-pressed", "true", timeout=3000)
    start = page.locator("#calibration-start-measure")
    expect(start, "start measure enabled (kiosk online + remote socket open)").to_be_enabled(timeout=15000)
    start.click()
    return "Mode A requested"


def close_wizard(page: Page) -> None:
    page.keyboard.press("Escape")
    expect(page.locator(SEL_WIZARD)).to_have_count(0, timeout=5000)


def handle_abort(result: ScenarioResult, pages: Dict[str, Optional[Page]], label: str) -> None:
    for name, pg in pages.items():
        shot = save_screenshot(pg, f"{label}_{name}")
        if shot:
            result.notes.append(f"screenshot: {shot}")


def close_quietly(*ctxs: Optional[BrowserContext]) -> None:
    for ctx in ctxs:
        if ctx is None:
            continue
        try:
            ctx.close()
        except Exception:  # noqa: BLE001
            pass


# --------------------------------------------------------------------------------------------
# S1 — zero overhead & zero mic
# --------------------------------------------------------------------------------------------


@dataclass
class SharedS1:
    acct: Account
    kiosk_ctx: BrowserContext
    kiosk: Page
    kiosk_watch: List[PageWatch]
    ws_tap: KioskWsTap


def run_s1(env: Env) -> Tuple[ScenarioResult, Optional[SharedS1]]:
    result = ScenarioResult("S1) zero-overhead & zero-mic on / and uncalibrated /kiosk")
    log("Scenario S1) zero-overhead / zero-mic")
    watches: List[PageWatch] = []
    landing_ctx: Optional[BrowserContext] = None
    kiosk_ctx: Optional[BrowserContext] = None
    landing: Optional[Page] = None
    kiosk: Optional[Page] = None
    shared: Optional[SharedS1] = None
    try:
        # service workers ALLOWED: a registered SW's install-time fetches show up in the context-level
        # request log, so a SW that eagerly precached /ml/ or calibration chunks would be caught.
        landing_ctx = env.new_context(sw=True)
        tracker = RequestTracker(landing_ctx)
        landing = landing_ctx.new_page()
        watches.append(PageWatch("landing").attach(landing))

        def landing_zero() -> str:
            resp = landing.goto(f"{env.frontend}/", wait_until="domcontentloaded", timeout=env.timeout_ms)
            assert resp is not None and resp.ok, f"HTTP {resp.status if resp else 'no response'}"
            try:
                landing.wait_for_load_state("networkidle", timeout=8000)
            except PlaywrightTimeoutError:
                pass
            landing.wait_for_timeout(1500)  # absence proof window
            sw_state = settle_service_worker(landing)
            assert gum_calls(landing) == 0, f"landing called getUserMedia {gum_calls(landing)}x"
            assert not tracker.ml, f"landing requested /ml/ or /worklets/: {tracker.ml}"
            assert not tracker.cal_chunks, f"landing requested calibration chunks: {tracker.cal_chunks}"
            workers = landing.evaluate("() => window.__workerUrls || []")
            assert not workers, f"landing constructed workers: {workers}"
            hits = js_with_calibration_code(tracker.js)
            assert not hits, f"landing loaded RoomCalibrator code in: {hits}"
            return (
                f"0 getUserMedia, 0 /ml/ + /worklets/, 0 calibration chunks "
                f"({len(set(tracker.js))} JS scanned, service worker: {sw_state})"
            )

        step(result, "landing / loads zero calibration bytes and never opens the mic", landing_zero)
        step(result, "sw.js install precache lists exclude /ml/, /worklets/ and calibration chunks",
             lambda: sw_precache_report(env.frontend))
        landing_ctx.close()
        landing_ctx = None

        acct = signup(env.backend, "s1")
        result.notes.append(f"account {acct.email}")
        ws_tap = KioskWsTap()
        kiosk_ctx = env.new_context(sw=True, ws_tap=ws_tap)
        ktracker = RequestTracker(kiosk_ctx)
        kiosk = open_paired_kiosk(env, kiosk_ctx, acct, result, watches)

        def kiosk_zero() -> str:
            kiosk.wait_for_timeout(3000)  # absence proof window (sockets, sync, timers run)
            sw_state = settle_service_worker(kiosk)
            assert gum_calls(kiosk) == 0, f"kiosk called getUserMedia {gum_calls(kiosk)}x"
            assert not ktracker.ml, f"kiosk requested /ml/ or /worklets/: {ktracker.ml}"
            assert not ktracker.cal_chunks, f"kiosk requested calibration chunks: {ktracker.cal_chunks}"
            modules = kiosk.evaluate("() => window.__workletModules || []")
            assert not modules, f"kiosk loaded worklet modules: {modules}"
            workers = kiosk.evaluate("() => window.__workerUrls || []")
            assert not workers, f"kiosk constructed workers: {workers}"
            hits = js_with_calibration_code(ktracker.js)
            assert not hits, f"kiosk eagerly loaded RoomCalibrator code in: {hits}"
            return (
                f"0 getUserMedia, 0 /ml/ + /worklets/, 0 workers "
                f"({len(set(ktracker.js))} JS scanned, service worker: {sw_state})"
            )

        step(result, "paired uncalibrated kiosk: zero mic, zero /ml/ + /worklets/, zero calibration code", kiosk_zero)

        def default_seal() -> str:
            seal = kiosk.locator(SEL_SEAL)
            expect(seal).to_contain_text(SEAL_DEFAULT_MARK, timeout=5000)
            text = seal.inner_text()
            assert_no_words(text, SEAL_UNCALIBRATED_FORBIDDEN, "uncalibrated seal")
            return text.strip().splitlines()[0]

        step(result, "uncalibrated seal shows default copy without calibration/AI words", default_seal)
        shared = SharedS1(acct=acct, kiosk_ctx=kiosk_ctx, kiosk=kiosk, kiosk_watch=watches, ws_tap=ws_tap)
    except SetupError as exc:
        result.setup_error = str(exc)
        log(f"  SETUP ERROR {exc}")
    except ScenarioAbort:
        handle_abort(result, {"landing": landing, "kiosk": kiosk}, "s1")
    except Exception as exc:  # noqa: BLE001
        result.failed.append(f"unexpected error: {exc!r}")
        log(traceback.format_exc())
    finally:
        close_quietly(landing_ctx)
        if shared is None:
            close_quietly(kiosk_ctx)
    finish(result, [w for w in watches if w.label == "landing"] if shared else watches)
    return result, shared


# --------------------------------------------------------------------------------------------
# S2 — 1-tap staff approval, decline, approve, remote drop & kiosk WS drop release the mic
# --------------------------------------------------------------------------------------------


def run_s2(env: Env, shared: Optional[SharedS1]) -> ScenarioResult:
    result = ScenarioResult("S2) remote → kiosk 1-tap approval + mic lifecycle")
    log("Scenario S2) 1-tap approval, decline, approve, remote drop, kiosk WS drop")
    watches: List[PageWatch] = []
    admin_ctx: Optional[BrowserContext] = None
    kiosk_ctx: Optional[BrowserContext] = None
    kiosk: Optional[Page] = None
    admin: Optional[Page] = None
    try:
        if shared is not None:
            acct, kiosk_ctx, kiosk, ws_tap = shared.acct, shared.kiosk_ctx, shared.kiosk, shared.ws_tap
            watches.extend(w for w in shared.kiosk_watch if w.label == "kiosk")
        else:
            acct = signup(env.backend, "s2")
            ws_tap = KioskWsTap()  # route_web_socket must be registered before /kiosk opens
            kiosk_ctx = env.new_context(sw=True, ws_tap=ws_tap)
            kiosk = open_paired_kiosk(env, kiosk_ctx, acct, result, watches)
        k = kiosk
        assert k is not None

        admin_ctx = env.new_context(gum=False, session=acct.session)
        admin = open_admin(env, admin_ctx, result, watches)
        a = admin

        # ---- 2a: banner without mic + decline ----
        step(result, "/app: zone online", lambda: wait_kiosk_online(a))
        step(result, "/app: start Mode A (single)", lambda: start_mode_a(a))

        def banner_awaiting() -> str:
            banner = k.locator(f'{SEL_BANNER}[data-phase="awaiting_confirm"]')
            expect(banner).to_be_visible(timeout=10000)
            expect(banner).to_contain_text(BANNER_TITLE)
            k.wait_for_timeout(500)  # give a (buggy) eager getUserMedia a chance to show up
            calls = gum_calls(k)
            assert calls == 0, f"mic opened before the staff tap ({calls} getUserMedia call(s))"
            return "approval banner shown, 0 getUserMedia"

        step(result, "2a kiosk shows approval banner and the mic stays closed", banner_awaiting)

        def decline() -> str:
            k.locator("#kiosk-calibration-cancel").click()
            expect(k.locator(SEL_BANNER)).to_have_count(0, timeout=5000)
            assert gum_calls(k) == 0, f"decline opened the mic ({gum_calls(k)} call(s))"
            wizard = a.locator(SEL_WIZARD)
            alert = wizard.locator("[role=alert]").filter(has_text=ALERT_KIOSK_DECLINED).first
            expect(alert, f"/app wizard alert must say {ALERT_KIOSK_DECLINED!r}").to_be_visible(timeout=10000)
            expect(wizard.get_by_role("button", name=RETRY_LABEL)).to_be_visible(timeout=5000)
            return f"banner cleared, 0 getUserMedia, /app: {alert.inner_text().strip()!r}"

        step(result, "2a kiosk decline clears banner, no mic, /app shows failure + retry", decline)

        def hold_approve(page_obj) -> None:
            btn = page_obj.locator("#kiosk-calibration-approve")
            box = btn.bounding_box()
            assert box is not None, "#kiosk-calibration-approve has no bounding box"
            page_obj.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
            page_obj.mouse.down()
            page_obj.wait_for_timeout(2200)
            page_obj.mouse.up()

        # ---- 2b: approve → mic live → remote page closed → mic released ----
        def retry_and_approve() -> str:
            retry = a.locator(SEL_WIZARD).get_by_role("button", name=RETRY_LABEL)
            expect(retry).to_be_enabled(timeout=10000)
            retry.click()
            expect(k.locator(f'{SEL_BANNER}[data-phase="awaiting_confirm"]')).to_be_visible(timeout=10000)
            assert gum_calls(k) == 0, "mic opened before approve"
            hold_approve(k)
            live = wait_until(lambda: gum_calls(k) >= 1 and "live" in gum_track_states(k), 20.0)
            assert live, f"mic never went live after approve (calls={gum_calls(k)}, states={gum_track_states(k)})"
            return f"getUserMedia x{gum_calls(k)}, tracks {gum_track_states(k)}"

        step(result, "2b retry + staff approve opens the mic", retry_and_approve)

        def running_patient_safe() -> str:
            expect(k.locator(f'{SEL_BANNER}[data-phase="running"]')).to_be_visible(timeout=3000)
            assert_no_words(waiting_room_text(k), WAITING_ROOM_FORBIDDEN, "waiting-room screen")
            return "running banner, no AI/측정/STI/A+"

        step(result, "2b running banner visible and waiting-room copy patient-safe", running_patient_safe)

        def remote_drop() -> str:
            # Anti-vacuous pre-conditions: a live mic track AND the running banner must exist right
            # before the drop, otherwise "all tracks ended" could be true for the wrong reason.
            before = gum_track_states(k)
            assert "live" in before, f"no live mic track right before closing /app (vacuous check): {before}"
            expect(
                k.locator(f'{SEL_BANNER}[data-phase="running"]'), "running banner right before closing /app"
            ).to_be_visible(timeout=2000)
            a.close()
            t0 = time.monotonic()
            # A real abort removes the banner entirely (count 0); an 8 s data-phase="ended" self-failure
            # notice would keep it in the DOM and must NOT count as released.
            released = wait_until(lambda: all_tracks_ended(k) and k.locator(SEL_BANNER).count() == 0, 4.0)
            assert released, (
                f"mic/banner not released ≤4s after remote disconnect: tracks={gum_track_states(k)}, "
                f"banner phases={banner_phases(k)} (must be [] — 'ended' means self-failure, not abort)"
            )
            return f"all {len(gum_track_states(k))} track(s) ended + banner removed after {time.monotonic() - t0:.2f}s"

        step(result, "2b closing /app mid-measurement releases the kiosk mic ≤4s and removes the banner", remote_drop)

        step(
            result,
            "2b previous masker playback restored on /kiosk (WebAudio output > -60 dBFS)",
            lambda: assert_playback_restored(k, "2b after remote disconnect"),
        )

        # ---- 2c: kiosk WS drop releases the mic immediately (Critic 4A #1) ----
        admin = admin_ctx.new_page()
        watches.append(PageWatch("admin-2").attach(admin))
        a2 = admin

        def reopen() -> str:
            resp = a2.goto(f"{env.frontend}/app", wait_until="domcontentloaded", timeout=env.timeout_ms)
            assert resp is not None and resp.ok
            expect(a2.locator(SEL_BADGE)).to_be_visible(timeout=25000)
            wait_kiosk_online(a2)
            return start_mode_a(a2)

        step(result, "2c fresh /app page starts Mode A again", reopen)

        def approve_again() -> str:
            expect(k.locator(f'{SEL_BANNER}[data-phase="awaiting_confirm"]')).to_be_visible(timeout=10000)
            before_live = gum_track_states(k).count("live")
            assert before_live == 0, f"stale live tracks before approve: {gum_track_states(k)}"
            hold_approve(k)
            live = wait_until(lambda: "live" in gum_track_states(k), 20.0)
            assert live, f"no new live mic track after approve: {gum_track_states(k)}"
            expect(k.locator(f'{SEL_BANNER}[data-phase="running"]')).to_be_visible(timeout=3000)
            return f"getUserMedia x{gum_calls(k)}, live again"

        step(result, "2c staff approve opens the mic again", approve_again)

        drop_state: Dict[str, int] = {}

        def kiosk_ws_drop() -> str:
            # Anti-vacuous pre-conditions (see 2b): live mic track + running banner right before the drop.
            before = gum_track_states(k)
            assert "live" in before, f"no live mic track right before the kiosk WS drop (vacuous check): {before}"
            expect(
                k.locator(f'{SEL_BANNER}[data-phase="running"]'), "running banner right before the kiosk WS drop"
            ).to_be_visible(timeout=2000)
            open_before = k.evaluate(
                "() => { window.__e2eOpenKioskWs = (window.__wsList || []).filter("
                "w => String(w.url).includes('/ws/kiosk') && w.readyState === 1);"
                " return window.__e2eOpenKioskWs.length; }"
            )
            assert open_before >= 1, f"kiosk has no open /ws/kiosk socket before the drop ({kiosk_ws_states(k)})"
            assert ws_tap.connects >= 1, "kiosk /ws/kiosk was not routed through route_web_socket (tap saw 0 connections)"
            drop_state["connects"] = ws_tap.connects
            t0 = time.monotonic()
            # Deterministic network-level drop: upstream close (backend cancels the session with
            # kiosk_disconnected and alerts /app) + page-side close (useKioskSocket.onclose → mic released).
            how = ws_tap.drop()
            forced = False
            if not wait_until(
                lambda: bool(k.evaluate("() => window.__e2eOpenKioskWs.every(w => w.readyState >= 2)")), 1.5
            ):
                forced = True  # route close did not reach the page: sever the page-side socket directly
                k.evaluate(
                    "() => window.__e2eOpenKioskWs.forEach(w => { if (w.readyState <= 1) w.close(3001, 'e2e-drop'); })"
                )
                result.notes.append(f"2c: route close ({how}) left the page WebSocket open; closed it page-side (harness fallback)")
            remaining = max(0.1, 4.0 - (time.monotonic() - t0))
            # banner count 0 = real abort; data-phase="ended" (8 s self-failure notice) must not pass.
            released = wait_until(lambda: all_tracks_ended(k) and k.locator(SEL_BANNER).count() == 0, remaining)
            elapsed = time.monotonic() - t0
            assert released, (
                f"mic/banner not released {elapsed:.2f}s after the kiosk WS drop: tracks={gum_track_states(k)}, "
                f"banner phases={banner_phases(k)} (must be [] — 'ended' means self-failure, not abort)"
            )
            return (
                f"all {len(gum_track_states(k))} track(s) ended + banner removed {elapsed:.2f}s after the drop "
                f"({how}; forced={forced})"
            )

        step(result, "2c kiosk WS drop (route_web_socket) releases the mic ≤4s and removes the banner", kiosk_ws_drop)

        def remote_exits_running() -> str:
            wizard = a2.locator(SEL_WIZARD)
            alert = wizard.locator("[role=alert]").filter(has_text=ALERT_KIOSK_DISCONNECTED).first
            expect(alert, f"/app wizard alert must say {ALERT_KIOSK_DISCONNECTED!r}").to_be_visible(timeout=15000)
            expect(wizard.locator("#calibration-start-measure")).to_have_count(0)
            expect(wizard.locator('[role=progressbar]')).to_have_count(0, timeout=3000)
            return alert.inner_text().strip()

        step(result, "2c /app wizard alerts 'kiosk disconnected' instead of freezing", remote_exits_running)

        step(
            result,
            "2c previous masker playback restored on /kiosk (WebAudio output > -60 dBFS)",
            lambda: assert_playback_restored(k, "2c after kiosk WS drop"),
        )

        def kiosk_reconnects() -> str:
            before = drop_state["connects"]

            def live_again() -> bool:
                states = kiosk_ws_states(k)  # a Playwright call per poll also pumps the route handler
                return 1 in states and ws_tap.connects > before

            assert wait_until(live_again, 30.0, 0.25), (
                f"kiosk /ws/kiosk did not reconnect: readyStates={kiosk_ws_states(k)}, "
                f"routed connections {ws_tap.connects} (was {before})"
            )
            expect(k.locator(SEL_SEAL)).to_be_visible(timeout=10000)
            assert all_tracks_ended(k), f"mic re-opened after reconnect: {gum_track_states(k)}"
            assert not banner_phases(k), f"calibration banner reappeared after reconnect: {banner_phases(k)}"
            return f"live kiosk WebSocket again ({ws_tap.connects - before} new routed connection(s)), mic still closed"

        step(result, "2c kiosk WebSocket reconnects live and the mic stays closed", kiosk_reconnects)
    except SetupError as exc:
        result.setup_error = str(exc)
        log(f"  SETUP ERROR {exc}")
    except ScenarioAbort:
        handle_abort(result, {"kiosk": kiosk, "admin": admin}, "s2")
    except Exception as exc:  # noqa: BLE001
        result.failed.append(f"unexpected error: {exc!r}")
        log(traceback.format_exc())
    finally:
        close_quietly(admin_ctx, kiosk_ctx)
    finish(result, watches)
    return result


# --------------------------------------------------------------------------------------------
# S3 — persistence, seal variants, report, toggle, rollback, reset
# --------------------------------------------------------------------------------------------


def wait_badge(page: Page, text: str, result: ScenarioResult, live_timeout_ms: int = 8000) -> str:
    """Live STATE_SYNC first; one reload as fallback (noted)."""
    badge = page.locator(SEL_BADGE)
    try:
        expect(badge).to_have_text(text, timeout=live_timeout_ms)
        return f"live update -> {text!r}"
    except AssertionError:
        page.reload(wait_until="domcontentloaded")
        expect(badge).to_have_text(text, timeout=20000)
        result.notes.append(f"badge {text!r} needed a reload (no live STATE_SYNC within {live_timeout_ms} ms)")
        return f"after reload -> {text!r}"


def run_s3(env: Env) -> ScenarioResult:
    result = ScenarioResult("S3) persistence, seal variants, report, toggle, rollback, reset")
    log("Scenario S3) persistence / report / toggle / rollback / reset")
    watches: List[PageWatch] = []
    kiosk_ctx: Optional[BrowserContext] = None
    admin_ctx: Optional[BrowserContext] = None
    kiosk: Optional[Page] = None
    admin: Optional[Page] = None
    try:
        acct = signup(env.backend, "s3")
        result.notes.append(f"account {acct.email}")
        kiosk_ctx = env.new_context()
        kiosk = open_paired_kiosk(env, kiosk_ctx, acct, result, watches)
        k = kiosk
        admin_ctx = env.new_context(gum=False, session=acct.session)
        admin = open_admin(env, admin_ctx, result, watches)
        a = admin

        def put_first() -> str:
            zone = put_profile_ok(
                env.backend, acct, make_profile("single", 0.42, 0.16, ["high_reverb_piano_tamed"], offset_s=-60)
            )
            grade = zone["calibration_profile"]["diagnostics"]["privacy_grade"]
            assert grade == "A+", f"derived grade should be A+, got {grade!r}"
            return "Profile #1 saved, grade A+"

        step(result, "PUT Profile #1 (STI 0.42 → 0.16)", put_first)

        def badge_a_plus() -> str:
            a.reload(wait_until="domcontentloaded")
            expect(a.locator(SEL_BADGE)).to_have_text(badge_with_grade("A+"), timeout=20000)
            expect(a.locator(SEL_TOGGLE)).to_have_attribute("aria-pressed", "true")
            return badge_with_grade("A+")

        step(result, "/app badge 'A+' and toggle pressed after reload", badge_a_plus)

        def report() -> str:
            a.locator(SEL_REPORT_BTN).click()
            rep = a.locator(SEL_REPORT)
            expect(rep).to_be_visible(timeout=5000)
            expect(a.locator(SEL_GRADE)).to_contain_text("A+")
            for needle in ("0.42", "0.16", "0.96 s", TIP_HIGH_REVERB):
                expect(rep).to_contain_text(needle)
            close_wizard(a)
            return "grade A+, STI 0.42→0.16, RT60 0.96 s, tip copy"

        step(result, "report shows grade, STI, RT60 and tip", report)

        def kiosk_calibrated_seal() -> str:
            seal = k.locator(SEL_SEAL)
            expect(seal).to_contain_text(SEAL_CALIBRATED_FULL, timeout=10000)
            assert gum_calls(k) == 0, f"kiosk opened the mic ({gum_calls(k)}x)"
            assert_no_words(waiting_room_text(k), WAITING_ROOM_FORBIDDEN, "waiting-room screen")
            return "calibrated seal, 0 getUserMedia, patient-safe"

        step(result, "kiosk seal switches to calibrated copy (no mic, no AI/측정/STI/A+)", kiosk_calibrated_seal)

        def put_second() -> str:
            zone = put_profile_ok(env.backend, acct, make_profile("single", 0.42, 0.24, ["high_reverb_piano_tamed"]))
            assert zone["calibration_profile"]["diagnostics"]["privacy_grade"] == "A"
            assert zone["has_calibration_backup"] is True, "Profile #1 should now be the backup"
            return wait_badge(a, badge_with_grade("A"), result)

        step(result, "PUT Profile #2 (grade A) updates /app badge", put_second)

        toggle = a.locator(SEL_TOGGLE)
        seal = k.locator(SEL_SEAL)

        def toggle_off() -> str:
            toggle.click()
            expect(toggle).to_have_attribute("aria-pressed", "false", timeout=8000)
            expect(a.locator(SEL_BADGE)).to_have_text(BADGE_PAUSED, timeout=5000)
            expect(seal).to_contain_text(SEAL_DEFAULT_MARK, timeout=10000)
            expect(seal).not_to_contain_text(SEAL_CALIBRATED_MARK)
            return "OFF: badge paused, kiosk seal back to default (live STATE_SYNC)"

        step(result, "1-tap toggle OFF reaches /app and /kiosk", toggle_off)

        def toggle_on() -> str:
            toggle.click()
            expect(toggle).to_have_attribute("aria-pressed", "true", timeout=8000)
            expect(a.locator(SEL_BADGE)).to_have_text(badge_with_grade("A"), timeout=5000)
            expect(seal).to_contain_text(SEAL_CALIBRATED_MARK, timeout=10000)
            return "ON: badge (A), kiosk seal calibrated"

        step(result, "1-tap toggle ON reaches /app and /kiosk", toggle_on)

        def rollback() -> str:
            a.locator(SEL_REPORT_BTN).click()
            wizard = a.locator(SEL_WIZARD)
            expect(a.locator(SEL_GRADE)).to_contain_text("A", timeout=5000)
            a.locator("#calibration-rollback-btn").click()
            wizard.locator("[role=alert]").get_by_role("button", name=CONFIRM_LABEL).click()
            expect(a.locator(SEL_GRADE)).to_contain_text("A+", timeout=8000)
            expect(a.locator(SEL_BADGE)).to_have_text(badge_with_grade("A+"), timeout=5000)
            return "report grade A+ again, badge (A+)"

        step(result, "1-tap rollback restores Profile #1", rollback)

        def reset() -> str:
            wizard = a.locator(SEL_WIZARD)
            if wizard.count() == 0:
                a.locator(SEL_REPORT_BTN).click()
            a.locator("#calibration-reset-btn").click()
            wizard.locator("[role=alert]").get_by_role("button", name=CONFIRM_LABEL).click()
            expect(wizard).to_have_count(0, timeout=8000)
            expect(a.locator(SEL_BADGE)).to_have_text(BADGE_NONE, timeout=5000)
            expect(a.locator(SEL_TOGGLE)).to_have_count(0)
            expect(a.locator(SEL_REPORT_BTN)).to_have_count(0)
            expect(seal).to_contain_text(SEAL_DEFAULT_MARK, timeout=10000)
            expect(seal).not_to_contain_text(SEAL_CALIBRATED_MARK)
            zone = get_zone(env.backend, acct)
            assert zone["calibration_profile"] is None and zone["has_calibration_backup"] is False, zone
            assert gum_calls(k) == 0, f"kiosk opened the mic ({gum_calls(k)}x)"
            return "modal closed, badge 미적용, toggle/report gone, kiosk default seal"

        step(result, "reset clears profile everywhere", reset)
    except SetupError as exc:
        result.setup_error = str(exc)
        log(f"  SETUP ERROR {exc}")
    except ScenarioAbort:
        handle_abort(result, {"kiosk": kiosk, "admin": admin}, "s3")
    except Exception as exc:  # noqa: BLE001
        result.failed.append(f"unexpected error: {exc!r}")
        log(traceback.format_exc())
    finally:
        close_quietly(admin_ctx, kiosk_ctx)
    finish(result, watches)
    return result


# --------------------------------------------------------------------------------------------
# S4 — Solo tier: Mode B lock + privacy filtering + WS plan_forbidden
# --------------------------------------------------------------------------------------------

WS_DUAL_START_JS = """
async ({ url, zoneId }) => new Promise((resolve) => {
  const seen = [];
  let ws;
  try { ws = new WebSocket(url); } catch (e) { resolve({ error: String(e), seen }); return; }
  const timer = setTimeout(() => { try { ws.close(); } catch (e) {} resolve({ timeout: true, seen }); }, 10000);
  ws.onopen = () => ws.send(JSON.stringify({
    type: 'CALIBRATION_START', zone_id: zoneId, mode: 'dual', request_id: 'solo-dual-1' }));
  ws.onmessage = (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
    seen.push(m.type);
    if (m.type === 'COMMAND_ERROR' && m.request_id === 'solo-dual-1') {
      clearTimeout(timer); try { ws.close(); } catch (e) {} resolve({ msg: m, seen });
    }
  };
  ws.onclose = (ev) => { clearTimeout(timer); resolve({ closed: ev.code, seen }); };
})
"""


def run_s4(env: Env) -> ScenarioResult:
    result = ScenarioResult("S4) Solo tier: Mode B lock, privacy filtering, plan_forbidden")
    log("Scenario S4) Solo tier lock")
    watches: List[PageWatch] = []
    kiosk_ctx: Optional[BrowserContext] = None
    admin_ctx: Optional[BrowserContext] = None
    kiosk: Optional[Page] = None
    admin: Optional[Page] = None
    try:
        acct = signup(env.backend, "s4")
        result.notes.append(f"account {acct.email}")

        status, sub = env.backend.request(
            "POST",
            f"{API}/billing/toss/issue-key",
            token=acct.token,
            body={"auth_key": "auth_ok_1234", "plan_tier": "solo", "billing_cycle": "monthly"},
        )
        if status != 200:
            raise SetupError(f"Solo upgrade via /billing/toss/issue-key failed: HTTP {status} {sub!r}")

        def solo_sub() -> str:
            s = get_subscription(env.backend, acct)
            feats = s.get("features", {})
            assert s["effective_tier"] == "solo", f"effective_tier={s['effective_tier']!r}"
            assert feats.get("room_calibration_basic") is True, feats
            assert feats.get("room_calibration_dual") is False, feats
            return "effective_tier solo, basic ✓, dual ✗"

        step(result, "subscription is Solo (basic only)", solo_sub)

        kiosk_ctx = env.new_context()
        kiosk = open_paired_kiosk(env, kiosk_ctx, acct, result, watches)
        k = kiosk

        def put_solo() -> str:
            zone = put_profile_ok(env.backend, acct, make_profile("single", 0.42, 0.16, ["high_reverb_piano_tamed"]))
            diag = zone["calibration_profile"]["diagnostics"]
            assert diag["privacy_grade"] is None, f"Solo response leaked privacy_grade={diag['privacy_grade']!r}"
            assert diag["estimated_sti_after"] is None and diag["tips"] == [], f"Solo response not filtered: {diag!r}"
            return "HTTP 200, privacy_grade/STI/tips filtered"

        step(result, "Solo Mode A PUT succeeds and the response is plan-filtered", put_solo)

        admin_ctx = env.new_context(gum=False, session=acct.session)
        admin = open_admin(env, admin_ctx, result, watches)
        a = admin

        def badge_no_grade() -> str:
            badge = a.locator(SEL_BADGE)
            expect(badge).to_have_text(BADGE_APPLIED, timeout=10000)
            text = badge.inner_text()
            assert "(A+)" not in text and "(A)" not in text, f"Solo badge shows a grade: {text!r}"
            return text.strip()

        step(result, "/app badge has no privacy grade", badge_no_grade)

        def report_upsell() -> str:
            a.locator(SEL_REPORT_BTN).click()
            rep = a.locator(SEL_REPORT)
            expect(rep).to_be_visible(timeout=5000)
            expect(a.locator(SEL_GRADE)).to_have_count(0)
            expect(rep).to_contain_text(CLINIC_PLAN_HINT)
            close_wizard(a)
            return "no grade block, Clinic upgrade hint shown"

        step(result, "report hides grade and shows the Clinic hint", report_upsell)

        def mode_b_locked() -> str:
            wait_kiosk_online(a)
            a.locator(SEL_START).click()
            dual = a.locator("#calibration-mode-dual")
            expect(dual).to_be_visible(timeout=5000)
            expect(dual).to_have_attribute("aria-disabled", "true")
            expect(dual).to_be_disabled()
            return "#calibration-mode-dual aria-disabled=true"

        step(result, "Mode B is locked for Solo", mode_b_locked)

        def upgrade_cta() -> str:
            a.locator("#calibration-mode-dual-upgrade").click()
            expect(a.locator("#panel-billing")).to_be_visible(timeout=5000)
            expect(a.locator(SEL_WIZARD)).to_have_count(0)
            return "#panel-billing visible"

        step(result, "Mode B upgrade CTA switches to the Billing tab", upgrade_cta)

        def ws_plan_forbidden() -> str:
            res = a.evaluate(
                WS_DUAL_START_JS, {"url": f"{env.ws_base}/ws/remote?token={acct.token}", "zoneId": acct.zone_id}
            )
            msg = res.get("msg") if isinstance(res, dict) else None
            assert msg, f"no COMMAND_ERROR for solo-dual-1: {res!r}"
            assert msg.get("code") == "plan_forbidden", f"expected plan_forbidden, got {msg!r}"
            assert "CALIBRATION_STARTED" not in res.get("seen", []), f"dual session started: {res!r}"
            expect(k.locator(SEL_BANNER)).to_have_count(0)
            assert gum_calls(k) == 0, "kiosk mic opened"
            return f"COMMAND_ERROR code=plan_forbidden ({msg.get('detail', '')!r}); kiosk untouched"

        step(result, "WS CALIBRATION_START(dual) → COMMAND_ERROR plan_forbidden", ws_plan_forbidden)
    except SetupError as exc:
        result.setup_error = str(exc)
        log(f"  SETUP ERROR {exc}")
    except ScenarioAbort:
        handle_abort(result, {"kiosk": kiosk, "admin": admin}, "s4")
    except Exception as exc:  # noqa: BLE001
        result.failed.append(f"unexpected error: {exc!r}")
        log(traceback.format_exc())
    finally:
        close_quietly(admin_ctx, kiosk_ctx)
    finish(result, watches)
    return result


# --------------------------------------------------------------------------------------------
# S5 — expired plan: locked but gracefully preserved
# --------------------------------------------------------------------------------------------


def expire_subscription(db_path: str, clinic_id: str) -> str:
    """Sets trial_ends_at to now-5min in the stored datetime format of this DB."""
    if not Path(db_path).is_file():
        raise SetupError(f"--db-path {db_path!r} does not exist")
    try:
        conn = sqlite3.connect(db_path, timeout=15)
    except sqlite3.Error as exc:
        raise SetupError(f"cannot open {db_path!r}: {exc}") from exc
    try:
        row = conn.execute("SELECT trial_ends_at FROM subscriptions WHERE clinic_id = ?", (clinic_id,)).fetchone()
        if row is None:
            raise SetupError(f"no subscriptions row for clinic {clinic_id} in {db_path!r} (wrong database?)")
        current = str(row[0] or "")
        past = datetime.now(timezone.utc) - timedelta(minutes=5)
        # SQLAlchemy's SQLite DateTime stores naive UTC 'YYYY-MM-DD HH:MM:SS.ffffff'; mirror what's there.
        sep = "T" if "T" in current else " "
        value = past.strftime(f"%Y-%m-%d{sep}%H:%M:%S")
        if re.search(r":\d\d\.\d+", current) or not current:
            value += past.strftime(".%f")
        if current.endswith("+00:00"):
            value += "+00:00"
        elif current.endswith("Z"):
            value += "Z"
        cur = conn.execute("UPDATE subscriptions SET trial_ends_at = ? WHERE clinic_id = ?", (value, clinic_id))
        conn.commit()
        if cur.rowcount != 1:
            raise SetupError(f"expected to update 1 subscription row, updated {cur.rowcount}")
        return f"trial_ends_at {current!r} -> {value!r}"
    except sqlite3.Error as exc:
        raise SetupError(f"SQLite update failed: {exc}") from exc
    finally:
        conn.close()


def run_s5(env: Env) -> ScenarioResult:
    result = ScenarioResult("S5) expired plan lock & graceful preservation")
    log("Scenario S5) expired plan")
    watches: List[PageWatch] = []
    kiosk_ctx: Optional[BrowserContext] = None
    admin_ctx: Optional[BrowserContext] = None
    kiosk: Optional[Page] = None
    admin: Optional[Page] = None
    try:
        if not env.db_path:
            raise SetupError("--db-path is required for S5 (path to the backend's SQLite database)")
        acct = signup(env.backend, "s5")
        result.notes.append(f"account {acct.email}")
        kiosk_ctx = env.new_context()
        kiosk = open_paired_kiosk(env, kiosk_ctx, acct, result, watches)

        def save_two() -> str:
            put_profile_ok(env.backend, acct, make_profile("single", 0.42, 0.16, offset_s=-60))
            zone = put_profile_ok(env.backend, acct, make_profile("single", 0.42, 0.24))
            assert zone["has_calibration_backup"] is True
            return "two profiles saved (backup exists)"

        step(result, "save Mode A profiles while on trial", save_two)
        step(result, "expire the trial in SQLite", lambda: expire_subscription(env.db_path or "", acct.clinic_id))

        def expired_sub() -> str:
            s = get_subscription(env.backend, acct)
            assert s["effective_tier"] == "expired", f"effective_tier={s['effective_tier']!r}"
            assert s.get("features", {}).get("room_calibration_basic") is False, s.get("features")
            return "effective_tier expired, basic ✗"

        step(result, "subscription reports expired", expired_sub)

        def put_forbidden() -> str:
            status, body = put_profile(env.backend, acct, make_profile("single", 0.42, 0.16, offset_s=60))
            assert status == 403, f"expected 403, got {status}: {body!r}"
            return "HTTP 403"

        step(result, "new calibration PUT is rejected (403)", put_forbidden)

        admin_ctx = env.new_context(gum=False, session=acct.session)
        admin = open_admin(env, admin_ctx, result, watches)
        a = admin

        def locked_but_applied() -> str:
            # The start button is also disabled while the tablet is offline, so prove the lock is the
            # PLAN's: tablet online + lock pill + expired-lock hint, and no "tablet offline" hint.
            expect(a.get_by_text(ONLINE_STATUS).first, "zone card must show the tablet online").to_be_visible(timeout=20000)
            start = a.locator(SEL_START)
            expect(start, "start button carries the plan-lock pill").to_contain_text(PLAN_LOCK_PILL, timeout=10000)
            expect(a.get_by_text(EXPIRED_LOCK_HINT).first, "expired-lock hint under the zone card").to_be_visible(timeout=5000)
            expect(a.get_by_text(KIOSK_OFFLINE_HINT)).to_have_count(0)
            expect(start).to_be_disabled(timeout=10000)
            expect(a.locator(SEL_BADGE)).to_have_text(BADGE_APPLIED, timeout=10000)
            return "tablet online, lock pill + expired hint shown, start disabled, badge still applied"

        step(result, "/app: start locked, saved profile still applied", locked_but_applied)

        def toggles() -> str:
            toggle = a.locator(SEL_TOGGLE)
            expect(toggle).to_have_attribute("aria-pressed", "true")
            toggle.click()
            expect(toggle).to_have_attribute("aria-pressed", "false", timeout=8000)
            expect(a.locator(SEL_BADGE)).to_have_text(BADGE_PAUSED, timeout=5000)
            toggle.click()
            expect(toggle).to_have_attribute("aria-pressed", "true", timeout=8000)
            expect(a.locator(SEL_BADGE)).to_have_text(BADGE_APPLIED, timeout=5000)
            assert get_zone(env.backend, acct)["calibration_enabled"] is True
            return "OFF → ON without error"

        step(result, "1-tap toggle still works when expired", toggles)

        def report_reset() -> str:
            a.locator(SEL_REPORT_BTN).click()
            wizard = a.locator(SEL_WIZARD)
            expect(a.locator(SEL_REPORT)).to_be_visible(timeout=5000)
            expect(a.locator("#calibration-rollback-btn")).to_have_count(0)
            a.locator("#calibration-reset-btn").click()
            wizard.locator("[role=alert]").get_by_role("button", name=CONFIRM_LABEL).click()
            expect(wizard).to_have_count(0, timeout=8000)
            expect(a.locator(SEL_BADGE)).to_have_text(BADGE_NONE, timeout=5000)
            zone = get_zone(env.backend, acct)
            assert zone["calibration_profile"] is None and zone["calibration_enabled"] is False, zone
            return "report opens, no rollback, reset cleared the profile"

        step(result, "report still opens, rollback hidden, reset still works", report_reset)
    except SetupError as exc:
        result.setup_error = str(exc)
        log(f"  SETUP ERROR {exc}")
    except ScenarioAbort:
        handle_abort(result, {"kiosk": kiosk, "admin": admin}, "s5")
    except Exception as exc:  # noqa: BLE001
        result.failed.append(f"unexpected error: {exc!r}")
        log(traceback.format_exc())
    finally:
        close_quietly(admin_ctx, kiosk_ctx)
    finish(result, watches)
    return result


# --------------------------------------------------------------------------------------------
# S6 — offline PWA persistence across reload
# --------------------------------------------------------------------------------------------

CACHED_STATE_JS = f"""
() => {{
  try {{
    const raw = localStorage.getItem({json.dumps(KIOSK_CACHE_KEY)});
    if (!raw) return {{ ok: false, reason: 'missing' }};
    const s = JSON.parse(raw);
    const z = s && s.zone;
    const bands = z && z.calibration_profile && z.calibration_profile.eq_bands;
    return {{ ok: !!z && z.calibration_enabled === true && Array.isArray(bands) && bands.length === 6,
             enabled: z ? z.calibration_enabled : null, bands: Array.isArray(bands) ? bands.length : null }};
  }} catch (e) {{ return {{ ok: false, reason: String(e) }}; }}
}}
"""

SW_READY_JS = """
async () => {
  if (!('serviceWorker' in navigator)) return { ok: false, reason: 'no serviceWorker API' };
  const ready = await Promise.race([
    navigator.serviceWorker.ready.then(() => true),
    new Promise((r) => setTimeout(() => r(false), 20000)),
  ]);
  return { ok: ready, controlled: !!navigator.serviceWorker.controller };
}
"""


def run_s6(env: Env) -> ScenarioResult:
    result = ScenarioResult("S6) offline PWA calibration persistence across reload")
    log("Scenario S6) offline PWA reload")
    watches: List[PageWatch] = []
    ctx: Optional[BrowserContext] = None
    kiosk: Optional[Page] = None
    try:
        acct = signup(env.backend, "s6")
        result.notes.append(f"account {acct.email}")
        ctx = env.new_context(sw=True)
        kiosk = open_paired_kiosk(env, ctx, acct, result, watches)
        k = kiosk

        step(
            result,
            "save a calibrated profile",
            lambda: (put_profile_ok(env.backend, acct, make_profile("single", 0.42, 0.16)), "saved")[1],
        )

        def cached_online() -> str:
            expect(k.locator(SEL_SEAL)).to_contain_text(SEAL_CALIBRATED_MARK, timeout=10000)
            ok = wait_until(lambda: bool(k.evaluate(CACHED_STATE_JS).get("ok")), 10.0, 0.2)
            assert ok, f"cached kiosk state missing calibration: {k.evaluate(CACHED_STATE_JS)!r}"
            return "seal calibrated, localStorage has 6-band profile"

        step(result, "online: calibrated seal + cached profile in localStorage", cached_online)

        def sw_control() -> str:
            res = k.evaluate(SW_READY_JS)
            assert res.get("ok"), (
                f"service worker never became ready ({res!r}); PwaRegister only registers /sw.js in a "
                "production build (next build && next start) or with NEXT_PUBLIC_ENABLE_SW_DEV=1"
            )
            # Always reload once ONLINE under SW control so the shell + every chunk goes through the SW
            # caches (clients.claim() can control the first load without having cached its chunks).
            k.reload(wait_until="domcontentloaded")
            k.wait_for_function("() => !!navigator.serviceWorker.controller", timeout=15000)
            expect(k.locator(SEL_SEAL)).to_contain_text(SEAL_CALIBRATED_MARK, timeout=15000)
            try:
                k.wait_for_load_state("networkidle", timeout=8000)
            except PlaywrightTimeoutError:
                pass
            cached = k.evaluate("async () => !!(await caches.match('/kiosk', { ignoreSearch: true }))")
            assert cached, "SW page cache has no /kiosk shell"
            return f"controlled (initially controlled={res.get('controlled')}), /kiosk shell cached"

        step(result, "service worker controls /kiosk and cached the shell", sw_control)

        def offline_reload() -> str:
            assert ctx is not None
            ctx.set_offline(True)
            k.reload(wait_until="domcontentloaded", timeout=env.timeout_ms)
            seal = k.locator(SEL_SEAL)
            expect(seal).to_contain_text(SEAL_CALIBRATED_FULL, timeout=20000)
            state = k.evaluate(CACHED_STATE_JS)
            assert state.get("ok"), f"cached profile lost after offline reload: {state!r}"
            calls = gum_calls(k)
            assert calls == 0, f"kiosk called getUserMedia {calls}x after offline reload"
            online = k.evaluate("() => navigator.onLine")
            assert online is False, "context is not actually offline"
            return "calibrated seal, 6-band cached profile, 0 getUserMedia (offline)"

        step(result, "OFFLINE reload keeps the calibrated seal and cached profile", offline_reload)
    except SetupError as exc:
        result.setup_error = str(exc)
        log(f"  SETUP ERROR {exc}")
    except ScenarioAbort:
        handle_abort(result, {"kiosk": kiosk}, "s6")
    except Exception as exc:  # noqa: BLE001
        result.failed.append(f"unexpected error: {exc!r}")
        log(traceback.format_exc())
    finally:
        if ctx is not None:
            try:
                ctx.set_offline(False)
            except Exception:  # noqa: BLE001
                pass
        close_quietly(ctx)
    finish(result, watches)
    return result


# --------------------------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------------------------


def reachable(url: str, timeout_s: float = 30.0) -> Optional[str]:
    deadline = time.monotonic() + timeout_s
    last_err = "unknown"
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=5) as resp:  # noqa: S310 - local URL
                if resp.status < 500:
                    return None
                last_err = f"HTTP {resp.status}"
        except urllib.error.HTTPError as exc:
            if exc.code < 500:
                return None
            last_err = f"HTTP {exc.code}"
        except Exception as exc:  # noqa: BLE001
            last_err = repr(exc)
        time.sleep(1)
    return last_err


def main() -> int:
    parser = argparse.ArgumentParser(description="CloudMask Room Calibration AI Playwright E2E suite")
    parser.add_argument("--frontend-url", default="http://127.0.0.1:3000", help="frontend base URL")
    parser.add_argument("--backend-url", default="http://127.0.0.1:8000", help="backend base URL")
    parser.add_argument("--db-path", default=None, help="backend SQLite DB file (required for S5)")
    parser.add_argument("--headed", action="store_true", help="run with a visible browser")
    parser.add_argument("--slowmo", type=int, default=0, help="slow down actions (ms)")
    parser.add_argument("--timeout", type=int, default=30000, help="navigation timeout (ms)")
    args = parser.parse_args()
    frontend = args.frontend_url.rstrip("/")
    backend_url = args.backend_url.rstrip("/")

    log(f"frontend {frontend} · backend {backend_url} · db {args.db_path or '(none)'}")
    for label, url in (("frontend", f"{frontend}/"), ("backend", f"{backend_url}/health")):
        err = reachable(url)
        if err:
            log(f"SETUP ERROR: {label} not reachable at {url} ({err})")
            return 2

    results: List[ScenarioResult] = []
    try:
        with sync_playwright() as pw:
            try:
                browser = pw.chromium.launch(
                    headless=not args.headed,
                    slow_mo=args.slowmo,
                    args=[
                        "--autoplay-policy=no-user-gesture-required",
                        "--use-fake-ui-for-media-stream",
                        "--use-fake-device-for-media-stream",
                    ],
                )
            except PlaywrightError as exc:
                log(f"SETUP ERROR: could not launch Chromium: {exc}")
                log("            python3 -m playwright install chromium")
                return 2

            env = Env(
                browser=browser,
                backend=Backend(backend_url),
                frontend=frontend,
                backend_url=backend_url,
                timeout_ms=args.timeout,
                db_path=args.db_path,
            )
            s1, shared = run_s1(env)
            results.append(s1)
            results.append(run_s2(env, shared))  # closes the shared kiosk context
            results.append(run_s3(env))
            results.append(run_s4(env))
            results.append(run_s5(env))
            results.append(run_s6(env))
            browser.close()
    except Exception as exc:  # noqa: BLE001
        log(f"HARNESS ERROR: {exc!r}")
        log(traceback.format_exc())
        return 2

    print("\n" + "=" * 78)
    print("CloudMask Room Calibration AI E2E summary")
    print("=" * 78)
    total_failed = 0
    setup_errors = 0
    for r in results:
        status = "PASS" if r.ok else ("SETUP" if r.setup_error and not r.failed else "FAIL")
        print(f"[{status:5}] {r.name}: {len(r.passed)} passed, {len(r.failed)} failed")
        if r.setup_error:
            print(f"    ! setup error: {r.setup_error}")
            setup_errors += 1
        for f in r.failed:
            print(f"    x {f}")
        for n in r.notes:
            print(f"    - {n}")
        total_failed += len(r.failed)
    print("=" * 78)
    # Assertion failures always win: a setup error in one scenario must never mask a real failure.
    if total_failed > 0:
        extra = f"; {setup_errors} scenario(s) also had setup errors" if setup_errors else ""
        print(f"RESULT: FAIL ({total_failed} assertion(s) failed{extra})")
        return 1
    if setup_errors > 0:
        print(f"RESULT: SETUP ERROR ({setup_errors} scenario(s) could not be set up, 0 assertion(s) failed)")
        return 2
    print("RESULT: PASS (all assertions passed)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
