#!/usr/bin/env python3
"""CloudMask permanent E2E smoke / regression suite (Playwright, standalone).

Usage:
    python3 frontend/tests/e2e_smoke.py --url http://127.0.0.1:3125 [--headed] [--slowmo MS]

Scenarios
  a) Landing page (/):
     - zero console errors and zero uncaught page errors;
     - clicking "10초 자동 비교 체험" (#sim-auto-tour) gives immediate feedback and starts the tour;
     - a rapid double-click (plus a forced third click) does NOT break or stall it;
     - the tour advances STEP 1/3 -> STEP 2/3 -> STEP 3/3 -> DONE and its clock keeps moving;
     - the masking slider updates cleanly (value + label + aria-valuetext);
     - Stop resets cleanly (progress hidden, play label back, button idle);
     - starting the 10s tour a second time works again.
  b) Kiosk page (/kiosk): loads with zero uncaught page errors, even with no backend running
     (backend network failures in the console are tolerated and listed as diagnostics).
  c) Admin page (/app): renders the auth screen with zero uncaught page errors.

Exit status: 0 only if every assertion passed; 1 on any assertion failure; 2 on setup errors
(Playwright missing, browser launch failure, server unreachable).
"""

from __future__ import annotations

import argparse
import re
import sys
import tempfile
import time
import traceback
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, List, Optional

try:
    from playwright.sync_api import (
        ConsoleMessage,
        Error as PlaywrightError,
        Page,
        TimeoutError as PlaywrightTimeoutError,
        expect,
        sync_playwright,
    )
except ImportError:  # pragma: no cover - environment check
    sys.stderr.write(
        "[e2e] Playwright for Python is not installed.\n"
        "      pip install playwright && python3 -m playwright install chromium\n"
    )
    sys.exit(2)


TOUR_LABELS = ("10초 자동 비교 체험", "10-second auto comparison")
TOUR_RESTART_LABELS = ("자동 비교 다시 듣기", "Replay auto comparison")
PLAY_LABELS = ("소리 켜고 비교 시작", "Turn on sound & compare")
STOP_LABELS = ("체험 정지", "Stop demo")

# Console noise that is legitimate when the backend is offline (kiosk/admin only).
BACKEND_OFFLINE_PATTERNS = [
    re.compile(p, re.IGNORECASE)
    for p in (
        r"Failed to load resource",
        r"net::ERR_",
        r"ERR_CONNECTION_REFUSED",
        r"WebSocket connection to .* failed",
        r"WebSocket is closed",
        r"Failed to fetch",
        r"NetworkError",
        r"the server responded with a status of (4\d\d|5\d\d)",
    )
]

PROGRESS_RE = re.compile(r"(\d+(?:\.\d+)?)s\s*/\s*10s")


# --------------------------------------------------------------------------------------------
# Result bookkeeping
# --------------------------------------------------------------------------------------------


@dataclass
class ScenarioResult:
    name: str
    passed: List[str] = field(default_factory=list)
    failed: List[str] = field(default_factory=list)
    notes: List[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.failed


class ScenarioAbort(Exception):
    """Raised to stop a scenario after a failure that later steps depend on."""


@dataclass
class PageWatch:
    """Collects console errors / uncaught exceptions / failed requests for one page."""

    console_errors: List[str] = field(default_factory=list)
    page_errors: List[str] = field(default_factory=list)
    failed_requests: List[str] = field(default_factory=list)

    def attach(self, page: Page) -> None:
        def on_console(msg: ConsoleMessage) -> None:
            if msg.type == "error":
                loc = msg.location or {}
                where = f" @ {loc.get('url', '')}:{loc.get('lineNumber', '')}" if loc else ""
                self.console_errors.append(f"{msg.text}{where}")

        page.on("console", on_console)
        page.on("pageerror", lambda exc: self.page_errors.append(f"{exc}"))
        page.on(
            "requestfailed",
            lambda req: self.failed_requests.append(
                f"{req.method} {req.url} -> {req.failure or 'failed'}"
            ),
        )


def log(msg: str) -> None:
    print(f"[e2e] {msg}", flush=True)


# Korean labels / em-dashes in diagnostics must never crash an ASCII-only CI console.
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(errors="backslashreplace")  # type: ignore[attr-defined]
    except (AttributeError, ValueError):
        pass


def step(result: ScenarioResult, name: str, fn: Callable[[], Optional[str]], critical: bool = True) -> None:
    """Runs one assertion step; records pass/fail. Critical failures abort the scenario."""
    t0 = time.monotonic()
    try:
        note = fn()
    except (AssertionError, PlaywrightTimeoutError, PlaywrightError) as exc:
        detail = str(exc).strip().splitlines()
        short = " | ".join(line.strip() for line in detail[:6] if line.strip())
        result.failed.append(f"{name}: {short}")
        log(f"  FAIL  {name} ({time.monotonic() - t0:.2f}s)\n        {short}")
        if critical:
            raise ScenarioAbort(name) from exc
        return
    result.passed.append(name)
    suffix = f" — {note}" if note else ""
    log(f"  ok    {name} ({time.monotonic() - t0:.2f}s){suffix}")


def save_screenshot(page: Page, label: str) -> Optional[str]:
    try:
        out = Path(tempfile.gettempdir()) / f"cloudmask_e2e_{label}_{int(time.time())}.png"
        page.screenshot(path=str(out), full_page=True)
        return str(out)
    except Exception:  # noqa: BLE001 - diagnostics only
        return None


def wait_until(predicate: Callable[[], bool], timeout_s: float, interval_s: float = 0.05) -> bool:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(interval_s)
    return predicate()


# --------------------------------------------------------------------------------------------
# Scenario a) Landing page + 10-second comparison tour
# --------------------------------------------------------------------------------------------


def read_tour_seconds(page: Page) -> Optional[float]:
    loc = page.locator("#sim-tour-progress")
    if loc.count() == 0 or not loc.is_visible():
        return None
    match = PROGRESS_RE.search(loc.inner_text())
    return float(match.group(1)) if match else None


def assert_no_error_notice(page: Page) -> Optional[str]:
    notice = page.locator("#sim-audio-notice")
    if notice.count() == 0:
        return None
    kind = notice.get_attribute("data-kind")
    text = notice.inner_text().strip()
    assert kind != "error", f"error notice shown: {text!r}"
    return f"info notice: {text!r}"


def wait_step(page: Page, n: int, timeout_ms: int) -> None:
    expect(
        page.locator("#sim-tour-progress").get_by_text(f"STEP {n}/3", exact=True),
        f"tour should reach STEP {n}/3",
    ).to_be_visible(timeout=timeout_ms)


def assert_clock_advances(page: Page, window_s: float = 0.6) -> str:
    first = read_tour_seconds(page)
    assert first is not None, "tour clock not readable"
    time.sleep(window_s)
    second = read_tour_seconds(page)
    assert second is not None, "tour clock disappeared"
    assert second > first, f"tour clock stalled ({first:.1f}s -> {second:.1f}s)"
    return f"{first:.1f}s -> {second:.1f}s"


def run_landing(page: Page, base_url: str, timeout_ms: int) -> ScenarioResult:
    result = ScenarioResult("landing /")
    watch = PageWatch()
    watch.attach(page)
    log("Scenario a) Landing page /")

    try:
        def load() -> str:
            resp = page.goto(f"{base_url}/", wait_until="domcontentloaded", timeout=timeout_ms)
            assert resp is not None and resp.ok, f"HTTP {resp.status if resp else 'no response'}"
            try:
                page.wait_for_load_state("networkidle", timeout=8000)
            except PlaywrightTimeoutError:
                pass  # long-lived connections are fine; DOM is what matters
            return f"HTTP {resp.status}"

        step(result, "landing loads", load)

        tour_btn = page.locator("#sim-auto-tour")
        toggle_btn = page.locator("#sim-play-toggle")
        progress = page.locator("#sim-tour-progress")

        def initial_state() -> str:
            expect(tour_btn, "tour button visible").to_be_visible(timeout=timeout_ms)
            tour_btn.scroll_into_view_if_needed()
            label = tour_btn.inner_text().strip()
            assert any(l in label for l in TOUR_LABELS), f"unexpected tour label {label!r}"
            expect(progress).to_be_hidden(timeout=2000)
            # Wait for hydration: React attaches handlers once the client bundle ran.
            page.wait_for_function(
                "() => { const b = document.querySelector('#sim-auto-tour');"
                " return !!b && Object.keys(b).some(k => k.startsWith('__react')); }",
                timeout=timeout_ms,
            )
            return label

        step(result, "tour button rendered & hydrated", initial_state)

        def rapid_double_click_starts_tour() -> str:
            t0 = time.monotonic()
            tour_btn.dblclick()
            # Forced extra click while a start may still be in flight (re-entrancy guard).
            tour_btn.click(force=True, no_wait_after=True)
            got_feedback = wait_until(
                lambda: tour_btn.get_attribute("data-state") in ("starting", "active"), 1.5
            )
            feedback_s = time.monotonic() - t0
            assert got_feedback, (
                f"no immediate feedback: data-state={tour_btn.get_attribute('data-state')!r}"
            )
            wait_step(page, 1, 6000)
            return f"feedback after {feedback_s * 1000:.0f}ms, STEP 1/3 after {time.monotonic() - t0:.2f}s"

        step(result, "click (rapid double + forced 3rd) starts tour immediately", rapid_double_click_starts_tour)

        step(result, "tour clock advances during STEP 1", lambda: assert_clock_advances(page))
        step(result, "no error notice after start", lambda: assert_no_error_notice(page), critical=False)

        def playing_ui() -> str:
            label = toggle_btn.inner_text().strip()
            assert any(l in label for l in STOP_LABELS), f"toggle should offer Stop, got {label!r}"
            return label

        step(result, "play toggle shows Stop while touring", playing_ui)

        def reach_step2() -> str:
            wait_step(page, 2, 8000)
            secs = read_tour_seconds(page)
            # A double-click must not have restarted/stalled the tour (STEP 2 begins at 3.0s).
            assert secs is not None and 2.5 <= secs <= 6.6, f"unexpected clock at STEP 2: {secs}"
            expect(page.locator("#sim-mode-naive_bgm")).to_have_attribute("aria-pressed", "true")
            return f"clock {secs:.1f}s"

        step(result, "advances to STEP 2/3 (naive BGM)", reach_step2)
        step(result, "tour clock advances during STEP 2", lambda: assert_clock_advances(page))

        def reach_step3() -> str:
            wait_step(page, 3, 8000)
            expect(page.locator("#sim-mode-cloudmask")).to_have_attribute("aria-pressed", "true")
            secs = read_tour_seconds(page)
            return f"clock {secs:.1f}s" if secs is not None else ""

        step(result, "advances to STEP 3/3 (CloudMask)", reach_step3)

        def slider_updates() -> str:
            slider = page.locator("#sim-masking-level")
            expect(slider, "masking slider visible in CloudMask mode").to_be_visible(timeout=3000)
            for value in ("40", "95", "82"):
                # Native prototype setter + bubbling input event: fires React's onChange reliably
                # (a plain el.value = v would be swallowed by React's value tracker).
                slider.evaluate(
                    """(el, v) => {
                        const setter = Object.getOwnPropertyDescriptor(
                          HTMLInputElement.prototype, 'value').set;
                        setter.call(el, v);
                        el.dispatchEvent(new Event('input', { bubbles: true }));
                        el.dispatchEvent(new Event('change', { bubbles: true }));
                    }""",
                    value,
                )
                expect(slider).to_have_value(value, timeout=2000)
                expect(slider).to_have_attribute("aria-valuetext", f"{value}%", timeout=2000)
                expect(page.get_by_text(f"{value}%", exact=True).first).to_be_visible(timeout=2000)
            slider.focus()
            page.keyboard.press("ArrowRight")
            expect(slider).to_have_value("83", timeout=2000)
            return "40% -> 95% -> 82% -> 83% (keyboard)"

        step(result, "masking slider updates cleanly", slider_updates)

        def tour_completes() -> str:
            expect(progress.get_by_text("DONE", exact=True), "tour should finish").to_be_visible(
                timeout=9000
            )
            label = tour_btn.inner_text().strip()
            assert any(l in label for l in TOUR_RESTART_LABELS), f"restart label expected, got {label!r}"
            return label

        step(result, "tour completes (DONE) and offers replay", tour_completes)
        step(result, "no error notice after tour", lambda: assert_no_error_notice(page), critical=False)

        def stop_resets() -> str:
            toggle_btn.click()
            expect(progress, "tour progress hidden after Stop").to_be_hidden(timeout=3000)
            expect(toggle_btn).to_contain_text(re.compile("|".join(map(re.escape, PLAY_LABELS))), timeout=3000)
            expect(tour_btn).to_have_attribute("data-state", "idle", timeout=3000)
            label = tour_btn.inner_text().strip()
            assert any(l in label for l in TOUR_LABELS), f"tour label not reset: {label!r}"
            return "idle"

        step(result, "Stop resets cleanly", stop_resets)

        def second_tour() -> str:
            t0 = time.monotonic()
            tour_btn.click()
            wait_step(page, 1, 6000)
            started = time.monotonic() - t0
            wait_step(page, 2, 8000)
            return f"STEP 1/3 after {started:.2f}s, STEP 2/3 after {time.monotonic() - t0:.2f}s"

        step(result, "10s tour works a second time", second_tour)
        step(result, "tour clock advances on second run", lambda: assert_clock_advances(page))

        def stop_mid_tour() -> str:
            toggle_btn.click()
            expect(progress).to_be_hidden(timeout=3000)
            expect(toggle_btn).to_contain_text(re.compile("|".join(map(re.escape, PLAY_LABELS))), timeout=3000)
            # Immediately restart after a stop: must not be swallowed by a stale in-flight start.
            tour_btn.click()
            wait_step(page, 1, 6000)
            toggle_btn.click()
            expect(progress).to_be_hidden(timeout=3000)
            return "stop -> restart -> stop OK"

        step(result, "stop mid-tour + immediate restart is race-free", stop_mid_tour)

        def page_still_responsive() -> str:
            value = page.evaluate("() => 1 + 1")
            assert value == 2, "page JS unresponsive"
            return ""

        step(result, "page responsive", page_still_responsive)

    except ScenarioAbort:
        shot = save_screenshot(page, "landing")
        if shot:
            result.notes.append(f"screenshot: {shot}")
    except Exception as exc:  # noqa: BLE001 - unexpected harness error is a failure, not a crash
        result.failed.append(f"unexpected error: {exc!r}")
        log(traceback.format_exc())

    # Landing page is strict: no console errors, no uncaught exceptions at all.
    if watch.page_errors:
        result.failed.append("uncaught page errors:\n      - " + "\n      - ".join(watch.page_errors))
    else:
        result.passed.append("zero uncaught page errors")
    if watch.console_errors:
        result.failed.append("console errors:\n      - " + "\n      - ".join(watch.console_errors))
    else:
        result.passed.append("zero console errors")
    audio_failures = [r for r in watch.failed_requests if "/audio/" in r]
    if audio_failures:
        result.notes.append("audio asset requests failed (synth fallback used):\n      - " + "\n      - ".join(audio_failures))
    return result


# --------------------------------------------------------------------------------------------
# Scenarios b) /kiosk and c) /app
# --------------------------------------------------------------------------------------------


def split_console(errors: List[str]) -> tuple[List[str], List[str]]:
    tolerated, unexpected = [], []
    for e in errors:
        (tolerated if any(p.search(e) for p in BACKEND_OFFLINE_PATTERNS) else unexpected).append(e)
    return tolerated, unexpected


def assert_no_crash_screen(page: Page) -> None:
    body = page.locator("body").inner_text(timeout=5000)
    assert "Application error" not in body, "Next.js 'Application error' screen rendered"
    assert "Unhandled Runtime Error" not in body, "Next.js runtime error overlay rendered"
    assert body.strip(), "page body is empty"


def run_simple_page(
    page: Page,
    base_url: str,
    path: str,
    name: str,
    timeout_ms: int,
    ready: Callable[[Page], str],
    settle_s: float,
) -> ScenarioResult:
    result = ScenarioResult(name)
    watch = PageWatch()
    watch.attach(page)
    log(f"Scenario {name}")
    try:
        def load() -> str:
            resp = page.goto(f"{base_url}{path}", wait_until="domcontentloaded", timeout=timeout_ms)
            assert resp is not None and resp.ok, f"HTTP {resp.status if resp else 'no response'}"
            return f"HTTP {resp.status}"

        step(result, f"{path} loads", load)
        step(result, f"{path} renders expected UI", lambda: ready(page))

        def settle() -> str:
            # Let offline retries / socket reconnects / timers run for a while.
            page.wait_for_timeout(int(settle_s * 1000))
            assert_no_crash_screen(page)
            return f"stable for {settle_s:.0f}s"

        step(result, f"{path} stays healthy (offline backend tolerated)", settle)
    except ScenarioAbort:
        shot = save_screenshot(page, path.strip("/") or "root")
        if shot:
            result.notes.append(f"screenshot: {shot}")
    except Exception as exc:  # noqa: BLE001
        result.failed.append(f"unexpected error: {exc!r}")
        log(traceback.format_exc())

    if watch.page_errors:
        result.failed.append("uncaught page errors:\n      - " + "\n      - ".join(watch.page_errors))
    else:
        result.passed.append("zero uncaught page errors")
    tolerated, unexpected = split_console(watch.console_errors)
    if unexpected:
        result.failed.append("unexpected console errors:\n      - " + "\n      - ".join(unexpected))
    else:
        result.passed.append("no unexpected console errors")
    if tolerated:
        result.notes.append(f"{len(tolerated)} tolerated backend-offline console message(s), e.g. {tolerated[0]!r}")
    return result


def kiosk_ready(page: Page) -> str:
    expect(page.locator("body")).not_to_be_empty(timeout=15000)
    page.wait_for_function(
        "() => document.body && document.body.innerText.trim().length > 0", timeout=15000
    )
    assert_no_crash_screen(page)
    return page.title()


def admin_ready(page: Page) -> str:
    auth_field = page.locator("input[type='email'], input[type='password'], input[autocomplete='username']")
    expect(auth_field.first, "auth screen input visible").to_be_visible(timeout=20000)
    assert_no_crash_screen(page)
    return f"{auth_field.count()} auth input(s)"


# --------------------------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------------------------


def server_reachable(base_url: str, timeout_s: float = 30.0) -> Optional[str]:
    deadline = time.monotonic() + timeout_s
    last_err = "unknown"
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(f"{base_url}/", timeout=5) as resp:  # noqa: S310 - local URL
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
    parser = argparse.ArgumentParser(description="CloudMask Playwright E2E smoke suite")
    parser.add_argument("--url", default="http://127.0.0.1:3125", help="frontend base URL")
    parser.add_argument("--headed", action="store_true", help="run with a visible browser")
    parser.add_argument("--slowmo", type=int, default=0, help="slow down actions (ms)")
    parser.add_argument("--timeout", type=int, default=30000, help="navigation timeout (ms)")
    args = parser.parse_args()
    base_url = args.url.rstrip("/")

    log(f"target {base_url}")
    err = server_reachable(base_url)
    if err:
        log(f"SETUP ERROR: frontend not reachable at {base_url} ({err})")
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

            def new_page() -> Page:
                context = browser.new_context(
                    locale="ko-KR",
                    viewport={"width": 1366, "height": 900},
                    service_workers="block",
                )
                page = context.new_page()
                page.set_default_timeout(15000)
                return page

            page = new_page()
            results.append(run_landing(page, base_url, args.timeout))
            page.context.close()

            page = new_page()
            results.append(
                run_simple_page(page, base_url, "/kiosk", "b) Kiosk /kiosk", args.timeout, kiosk_ready, 4.0)
            )
            page.context.close()

            page = new_page()
            results.append(
                run_simple_page(page, base_url, "/app", "c) Admin /app", args.timeout, admin_ready, 2.0)
            )
            page.context.close()

            browser.close()
    except Exception as exc:  # noqa: BLE001
        log(f"HARNESS ERROR: {exc!r}")
        log(traceback.format_exc())
        return 2

    print("\n" + "=" * 72)
    print("CloudMask E2E smoke summary")
    print("=" * 72)
    total_failed = 0
    for r in results:
        status = "PASS" if r.ok else "FAIL"
        print(f"[{status}] {r.name}: {len(r.passed)} passed, {len(r.failed)} failed")
        for f in r.failed:
            print(f"    x {f}")
        for n in r.notes:
            print(f"    - {n}")
        total_failed += len(r.failed)
    print("=" * 72)
    if total_failed:
        print(f"RESULT: FAIL ({total_failed} assertion(s) failed)")
        return 1
    print("RESULT: PASS (all assertions passed)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
