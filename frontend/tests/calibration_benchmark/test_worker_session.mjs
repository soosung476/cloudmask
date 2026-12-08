#!/usr/bin/env node
/**
 * CloudMask Room Calibration Worker session harness (docs/ROOM_CALIBRATION_AI_DESIGN.md §4.1–§4.5, §7.1).
 *
 * Drives the REAL `CalibrationWorkerSession` (room-calibration.worker.ts) with 512-sample
 * [mic(512), ref(512)] packets exactly as voice-capture.worklet.js posts them, built from the
 * deterministic synthetic room / speaker / wall acoustics in synth.mjs:
 *
 *   1. Mode A E2E   pilot → ambient → sweep → solve → harsh feedback → reset
 *   2. Mode B E2E   pilot → ambient → sweep (BT) → leakage (1.0 s late onset) → solve → live rescore
 *   3. Safety       silent ambient, noise-only sweep, out-of-order commands, mid-capture abort,
 *                   static zero-network / zero-storage scan of the Worker, RoomCalibrator and
 *                   LtassProbePlayer sources
 *   4. Hardening    muted-phone leakage (probeDetected), CLIPPING, 150 ms ref lead, 9.5 s buffer
 *                   bound, ABORT → ABORTED ack, unclamped referenceGainDb coupling
 *   5. Lifecycle    the REAL RoomCalibrator against a mock host (lease tokens), fake Worker,
 *                   fake getUserMedia and a fake clock: mic denied, hidden tab, double abort,
 *                   stale-lease quick retry, track.onended, commit after abort, …
 *   6. Track B P0/P1 Worker: pilot SNR re. ambient, occupancy guard (speechDetected), Mode B
 *                   2-stage reference (leakage_ref → twoStage leakage), per-axis tuner steps
 *   7. Track B P0/P1 lifecycle: ambient-first order, OCCUPIED_ROOM, ≤ 70 dBA SPL pilot cap /
 *                   SAFETY_SPL_EXCEEDED / SNR ≥ 25 stop, measurement lease vs 10 min tuning
 *                   draft, per-stage deadlines, placement mic gate around the 1 m reference
 *
 * Zero-recording: `areBuffersZeroed()` is asserted after EVERY stage, and every packet handed to
 * the session must come back zeroed.
 *
 * The TypeScript sources are transpiled (typescript.transpileModule, no type-check) into
 * frontend/node_modules/.cache/calibration_worker_test/ preserving the src/audio layout.
 *
 *   node frontend/tests/calibration_benchmark/test_worker_session.mjs
 *
 * Exit code 0 only when every check passes.
 */

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  BANDS,
  SR,
  ambientNoise,
  add,
  butter4,
  clickTrain,
  cascade,
  convolve,
  dbToAmp,
  delay,
  makeRir,
  pinkNoise,
  scale,
  syllabicSpeechLike,
} from "./synth.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND = path.resolve(HERE, "..", "..");
const AUDIO_SRC = path.join(FRONTEND, "src", "audio");
const BUILD_DIR = path.join(FRONTEND, "node_modules", ".cache", "calibration_worker_test");

// ---------------------------------------------------------------------------
// 1. Transpile the real TypeScript modules to ESM
// ---------------------------------------------------------------------------

const MODULES = [
  "biquadMath",
  "voice/echoSuppressor",
  "calibration/types",
  "calibration/probeGenerator",
  "calibration/roomAnalyzer",
  "calibration/stiSolver",
  "calibration/preferenceTuner",
  "calibration/workerProtocol",
  "calibration/room-calibration.worker",
  "calibration/RoomCalibrator",
];

function build() {
  const require = createRequire(path.join(FRONTEND, "package.json"));
  const ts = require("typescript");
  for (const rel of MODULES) {
    const src = fs.readFileSync(path.join(AUDIO_SRC, `${rel}.ts`), "utf8");
    const out = ts.transpileModule(src, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        isolatedModules: true,
        verbatimModuleSyntax: false,
      },
      fileName: `${path.basename(rel)}.ts`,
    });
    const code = out.outputText.replace(
      /(from\s+|import\s*\(\s*|import\s+)(["'])(\.{1,2}\/[^"']+?)(\.m?js)?\2/g,
      (_m, pre, q, spec) => `${pre}${q}${spec}.mjs${q}`
    );
    const dest = path.join(BUILD_DIR, `${rel}.mjs`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, code);
  }
}

build();

const imp = (rel) => import(pathToFileURL(path.join(BUILD_DIR, `${rel}.mjs`)).href);
const bm = await imp("biquadMath");
const probe = await imp("calibration/probeGenerator");
const sti = await imp("calibration/stiSolver");
const proto = await imp("calibration/workerProtocol");
const { CalibrationWorkerSession } = await imp("calibration/room-calibration.worker");
const analyzer = await imp("calibration/roomAnalyzer");
const tunerMod = await imp("calibration/preferenceTuner");

const KELLET = {
  sections: bm.KELLET_SECTIONS,
  direct: bm.KELLET_DIRECT,
  delayed: bm.KELLET_DELAYED,
  dcR: bm.dcBlockCoefficient(SR),
};
const FIXED_NOW = () => new Date("2026-12-08T00:00:00Z");

// ---------------------------------------------------------------------------
// 2. Check bookkeeping
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;
const fmt = (v) => (typeof v === "number" ? (Number.isInteger(v) ? String(v) : v.toFixed(3)) : String(v));
function check(name, ok, detail = "") {
  if (ok) passed++;
  else failed++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail !== "" ? `  (${fmt(detail)})` : ""}`);
  return ok;
}
function section(title) {
  console.log(`\n=== ${title} ===`);
}

// ---------------------------------------------------------------------------
// 3. Session driver (worklet packet emulation)
// ---------------------------------------------------------------------------

const FRAME = proto.CAL_FRAME_SIZE;
const PACKET = proto.CAL_PACKET_SIZE;
const AMBIENT_RMS = 0.002;
const SPEAKER_COUPLING = 0.07;
const REF_MASTER_VOLUME = 65;
const REF_VOLUME_GAIN = Math.pow(REF_MASTER_VOLUME / 100, 1.4);

function makeSession() {
  const inbox = [];
  const session = new CalibrationWorkerSession(
    (msg) => {
      // Everything the Worker posts must survive structured clone (postMessage contract).
      inbox.push(structuredClone(msg));
    },
    { now: FIXED_NOW }
  );
  return { session, inbox };
}

/**
 * Streams [mic, ref] through `session` in worklet-sized packets until a message of `untilType`
 * (or an ERROR) arrives, or `maxPackets` were sent. Returns { msg, packets, leakedPackets }.
 */
function stream(env, mic, ref, untilType, { maxPackets = Infinity } = {}) {
  const { session, inbox } = env;
  const start = inbox.length;
  const n = Math.max(mic.length, ref ? ref.length : 0);
  let packets = 0;
  let leakedPackets = 0;
  for (let off = 0; off < n && packets < maxPackets; off += FRAME) {
    const pkt = new Float32Array(PACKET);
    for (let i = 0; i < FRAME && off + i < mic.length; i++) pkt[i] = mic[off + i];
    if (ref) for (let i = 0; i < FRAME && off + i < ref.length; i++) pkt[FRAME + i] = ref[off + i];
    session.pushPacket(pkt);
    packets++;
    if (pkt.some((v) => v !== 0)) leakedPackets++;
    const got = inbox.slice(start).find((m) => m.type === untilType || m.type === "ERROR");
    if (got) return { msg: got, packets, leakedPackets };
  }
  return { msg: inbox.slice(start).find((m) => m.type === untilType || m.type === "ERROR") ?? null, packets, leakedPackets };
}

function lastOf(env, type) {
  for (let i = env.inbox.length - 1; i >= 0; i--) if (env.inbox[i].type === type) return env.inbox[i];
  return null;
}

/** Speaker → mic: coupling × path(x) + steady ambient noise, length n. */
function room(x, path, n, seed) {
  const wet = path(x);
  const mic = ambientNoise(n, seed, AMBIENT_RMS);
  for (let i = 0; i < n && i < wet.length; i++) mic[i] += SPEAKER_COUPLING * wet[i];
  return mic;
}

const pilotSignal = (sec) => pinkNoise(Math.round(sec * SR), 77, dbToAmp(-24), KELLET);

function pilotStage(env, spk, seed) {
  const pilot = pilotSignal(1.0);
  const mic = room(pilot, spk, pilot.length, seed);
  env.session.startCapture("pilot", 0.8);
  const r = stream(env, mic, pilot, "PILOT_RESULT");
  const n = Math.round(0.8 * SR);
  const m32 = Float32Array.from(mic.subarray(0, n));
  let peak = 0;
  let ss = 0;
  for (const v of m32) {
    peak = Math.max(peak, Math.abs(v));
    ss += v * v;
  }
  return { r, expectPeak: peak, expectRmsDb: 10 * Math.log10(ss / n) };
}

function ambientStage(env, seed, override) {
  const mic = override ?? ambientNoise(Math.round(5.2 * SR), seed, AMBIENT_RMS);
  env.session.startCapture("ambient", 5.0);
  return stream(env, mic, null, "AMBIENT_RESULT");
}

const SEQ = probe.generateDualEssSequence();
const SWEEP_SEC = SEQ.totalLen / SR + 0.65;

function sweepStage(env, spk, seed, micOverride) {
  const n = Math.round(SWEEP_SEC * SR) + 4 * FRAME;
  const ref = new Float64Array(n);
  ref.set(scale(SEQ.signal, REF_VOLUME_GAIN), 0);
  const mic = micOverride ? micOverride(n) : room(ref, spk, n, seed);
  env.session.startCapture("sweep", SWEEP_SEC);
  return stream(env, mic, ref, "SWEEP_RESULT");
}

function leakageStage(env, leakPath, gainDb, seed, leadSec) {
  const p = Float64Array.from(probe.generateLtassSpeechProbe());
  const through = scale(leakPath(p), dbToAmp(gainDb));
  const n = Math.round(7.6 * SR);
  const rx = ambientNoise(n, seed, AMBIENT_RMS);
  const lead = Math.round(leadSec * SR);
  for (let i = 0; i < through.length && lead + i < n; i++) rx[lead + i] += through[i];
  env.session.startCapture("leakage", 7.5);
  return stream(env, rx, null, "LEAKAGE_RESULT");
}

function profileBoundsOk(p) {
  return (
    p.version === 1 &&
    p.solver_id === "dsp-sti-v1" &&
    Array.isArray(p.eq_bands) &&
    p.eq_bands.length === 6 &&
    p.eq_bands.every((b) => Number.isFinite(b.gain_db) && b.gain_db >= -6 && b.gain_db <= 3.5) &&
    ["A+", "A", "B", "C"].includes(p.diagnostics.privacy_grade) &&
    Number.isFinite(p.diagnostics.estimated_sti_after)
  );
}

const jsonBytes = (v) => Buffer.byteLength(JSON.stringify(v), "utf8");
const eqOf = (p, f) => p.eq_bands.find((b) => b.freq === f).gain_db;

// ---------------------------------------------------------------------------
// 4. Mode A E2E
// ---------------------------------------------------------------------------

{
  section("1. Mode A (single device) end-to-end");
  const env = makeSession();
  const s = env.session;
  const rir = makeRir({ rt60: 0.5, seed: 303, tailDb: -3 });
  const spk = (x) => delay(convolve(x, rir), Math.round(0.01 * SR));
  check("fresh session buffers zeroed", s.areBuffersZeroed());

  // Idle packets (no active capture) are zeroed and ignored.
  const idle = stream(env, ambientNoise(4 * FRAME, 1, AMBIENT_RMS), null, "NEVER");
  check("idle packets dropped & zeroed", idle.msg === null && idle.leakedPackets === 0 && s.areBuffersZeroed());

  const pl = pilotStage(env, spk, 101);
  const pr = pl.r.msg;
  check("pilot → PILOT_RESULT", pr?.type === "PILOT_RESULT", pr?.type);
  check("pilot peakAbs exact", pr && Math.abs(pr.peakAbs - pl.expectPeak) < 1e-6, `${pr?.peakAbs?.toFixed(4)} vs ${pl.expectPeak.toFixed(4)}`);
  check("pilot rmsDb exact", pr && Math.abs(pr.rmsDb - pl.expectRmsDb) < 0.01, `${pr?.rmsDb?.toFixed(2)} vs ${pl.expectRmsDb.toFixed(2)} dBFS`);
  check("pilot within auto-level window (peak ≤ −3 dBFS, RMS ≥ −52 dBFS)", pr && pr.peakAbs <= 0.708 && pr.rmsDb >= -52, `peak ${pr?.peakAbs?.toFixed(3)}, ${pr?.rmsDb?.toFixed(1)} dBFS`);
  check("pilot: every packet zeroed after use", pl.r.leakedPackets === 0);
  check("pilot: buffers zeroed", s.areBuffersZeroed() && s.activePhase === null);

  const ar = ambientStage(env, 102);
  check("ambient → AMBIENT_RESULT", ar.msg?.type === "AMBIENT_RESULT", ar.msg?.type);
  check("ambient isSteady === true", ar.msg?.isSteady === true, `std ${ar.msg?.stationarityStdDb?.toFixed(2)} dB, ${ar.msg?.overallDb?.toFixed(1)} dBFS`);
  check("ambient: buffers zeroed", s.areBuffersZeroed() && ar.leakedPackets === 0);

  const sr = sweepStage(env, spk, 103);
  const sw = sr.msg;
  check("sweep → SWEEP_RESULT", sw?.type === "SWEEP_RESULT", sw?.type);
  check("sweep isValid === true", sw?.isValid === true, `PMR ${sw?.delayPmr?.toFixed(1)}`);
  check("sweep delayMs ≈ 10 ms (±3)", sw && Math.abs(sw.delayMs - 10) <= 3, sw?.delayMs);
  check("sweep not bluetooth", sw?.isBluetooth === false);
  check("sweep roomRt60Sec ≈ 0.5 s (±20%)", sw && Math.abs(sw.roomRt60Sec - 0.5) <= 0.1, sw?.roomRt60Sec);
  check("sweep thdPercent finite", sw && Number.isFinite(sw.thdPercent), sw?.thdPercent);
  check("sweep: mic & ref buffers zeroed", s.areBuffersZeroed() && sr.leakedPackets === 0);

  s.solve("single", REF_MASTER_VOLUME, "counseling");
  const so = lastOf(env, "SOLVE_RESULT");
  check("solve → SOLVE_RESULT", !!so && !lastOf(env, "ERROR"), lastOf(env, "ERROR")?.message ?? "");
  if (so) {
    const p = so.profile;
    check("profile valid & clamped", profileBoundsOk(p));
    check("profile.mode === single", p.mode === "single");
    check("profile leakage_type (Mode A prior)", typeof p.diagnostics.leakage_type === "string", p.diagnostics.leakage_type);
    check("profile calibrated_at injected", p.calibrated_at === FIXED_NOW().toISOString(), p.calibrated_at);
    check("profile JSON < 4 KB", jsonBytes(p) < 4096, `${jsonBytes(p)} B`);
    check("whole SOLVE_RESULT message JSON < 4 KB", jsonBytes(so) < 4096, `${jsonBytes(so)} B`);
    check("tuneState round 0 / not done", so.tuneState.round === 0 && so.tuneState.done === false);
    check("solveMs finite", Number.isFinite(so.solveMs), `${so.solveMs.toFixed(1)} ms`);
    const cm = s.currentMeasurement;
    check(
      "C-H2: 1.5 m room → measurement.nearField === false, finite drrDb, no near_field_placement tip",
      cm?.nearField === false && Number.isFinite(cm?.drrDb) && !p.diagnostics.tips.includes("near_field_placement"),
      `DRR ${cm?.drrDb?.toFixed(1)} dB, tips ${p.diagnostics.tips.join(",")}`
    );
    console.log(`        SOLVE_RESULT message ${jsonBytes(so)} B · STI ${p.diagnostics.estimated_sti_before} → ${p.diagnostics.estimated_sti_after} (${p.diagnostics.privacy_grade})`);
  }
  check("solve: buffers zeroed", s.areBuffersZeroed());

  s.applyFeedback("harsh");
  const tu = lastOf(env, "TUNE_RESULT");
  check("harsh → TUNE_RESULT round 1", tu?.tuneState.round === 1 && tu.tuneState.axes.warmth > 0, tu?.tuneState.axes.warmth);
  if (tu && so) {
    const before = eqOf(so.tuneState.profile, 2000);
    const after = eqOf(tu.tuneState.profile, 2000);
    check("harsh lowers 2 kHz EQ", after < before, `${before} → ${after} dB`);
    check("tuned profile still clamped", profileBoundsOk(tu.tuneState.profile));
  }
  s.resetTuning();
  const rs = lastOf(env, "TUNE_RESULT");
  check(
    "resetTuning → round 0, axes 0",
    rs?.tuneState.round === 0 && rs.tuneState.axes.masking === 0 && rs.tuneState.axes.warmth === 0 && rs.tuneState.axes.piano === 0
  );
  check("tuning: buffers zeroed", s.areBuffersZeroed());

  s.dispose();
  check("dispose: buffers zeroed, no measurement", s.areBuffersZeroed() && s.currentMeasurement === null);
}

{
  section("1b. C-H2 near-field placement through the Worker (0.15 m behind 150 ms Bluetooth)");
  const env = makeSession();
  const s = env.session;
  // 0.15 m: same room, direct sound +20 dB re. the 1.5 m placement → reflections / tail −20 dB.
  const rirNear = Float64Array.from(makeRir({ rt60: 0.5, seed: 303, tailDb: -3 }));
  for (let i = 1; i < rirNear.length; i++) rirNear[i] *= dbToAmp(-20);
  const spk = (x) => delay(convolve(x, rirNear), Math.round(0.15 * SR));
  ambientStage(env, 112);
  const sw = sweepStage(env, spk, 113).msg;
  check("near-field sweep valid, Bluetooth delay (> 100 ms)", sw?.type === "SWEEP_RESULT" && sw.isValid === true && sw.delayMs > 100, `${sw?.delayMs?.toFixed(1)} ms, PMR ${sw?.delayPmr?.toFixed(1)}`);
  s.solve("single", REF_MASTER_VOLUME, "counseling");
  const so = lastOf(env, "SOLVE_RESULT");
  const cm = s.currentMeasurement;
  check(
    "near-field: measurement.nearField === true via DRR > 14 dB",
    !!so && cm?.nearField === true && cm.drrDb > 14,
    `DRR ${cm?.drrDb?.toFixed(1)} dB, ${lastOf(env, "ERROR")?.message ?? ""}`
  );
  check(
    "near-field: near_field_placement tip in SOLVE_RESULT (≤ 3 tips)",
    !!so && so.profile.diagnostics.tips.includes("near_field_placement") && so.profile.diagnostics.tips.length <= 3,
    so?.profile.diagnostics.tips.join(",")
  );
  check("near-field: profile still valid & clamped", !!so && profileBoundsOk(so.profile));
  s.dispose();
  check("near-field: dispose zeroes buffers", s.areBuffersZeroed() && s.currentMeasurement === null);
}

// ---------------------------------------------------------------------------
// 5. Mode B E2E
// ---------------------------------------------------------------------------

{
  section("2. Mode B (dual device) end-to-end");
  const env = makeSession();
  const s = env.session;
  const rir = makeRir({ rt60: 0.5, seed: 303, tailDb: -3 });
  // Bluetooth speaker: 160 ms latency + C3 low-mid build-up.
  const spk = (x) => delay(convolve(x, rir), Math.round(0.16 * SR));
  const wall = (x) => cascade(x, [...butter4("highpass", 200), ...butter4("lowpass", 900)]);
  const leakPath = (x) => convolve(wall(x), makeRir({ rt60: 0.5, seed: 304, tailDb: -3 }));

  const pl = pilotStage(env, spk, 201);
  check("pilot → PILOT_RESULT", pl.r.msg?.type === "PILOT_RESULT");
  check("pilot: buffers zeroed", s.areBuffersZeroed());

  const ar = ambientStage(env, 202);
  check("ambient isSteady === true", ar.msg?.isSteady === true);
  check("ambient: buffers zeroed", s.areBuffersZeroed());

  const sw = sweepStage(env, spk, 203).msg;
  check("sweep isValid === true", sw?.isValid === true, `PMR ${sw?.delayPmr?.toFixed(1)}`);
  check("sweep delayMs ≈ 160 ms (±3)", sw && Math.abs(sw.delayMs - 160) <= 3, sw?.delayMs);
  check("sweep isBluetooth === true", sw?.isBluetooth === true);
  check("sweep: buffers zeroed", s.areBuffersZeroed());

  const lr = leakageStage(env, leakPath, -36, 204, 1.0);
  check("leakage (1.0 s late onset) → LEAKAGE_RESULT", lr.msg?.type === "LEAKAGE_RESULT" && lr.msg.hasLeakageData === true);
  check("leakage probeDetected === true", lr.msg?.probeDetected === true, `max band ${lr.msg?.maxBandSnrDb?.toFixed(1)} dB`);
  check("leakage: buffers zeroed", s.areBuffersZeroed() && lr.leakedPackets === 0);

  s.solve("dual", REF_MASTER_VOLUME, "counseling");
  const so = lastOf(env, "SOLVE_RESULT");
  check("solve → SOLVE_RESULT", !!so && !lastOf(env, "ERROR"), lastOf(env, "ERROR")?.message ?? "");
  if (so) {
    const p = so.profile;
    const d = p.diagnostics;
    check("profile.mode === dual", p.mode === "dual");
    check("leakage_type === low_mid_wall", d.leakage_type === "low_mid_wall", d.leakage_type);
    check("diagnostics.is_bluetooth", d.is_bluetooth === true);
    check("profile valid & clamped", profileBoundsOk(p));
    check("profile JSON < 4 KB", jsonBytes(p) < 4096, `${jsonBytes(p)} B`);
    check("measurement carries 15-band leakage", s.currentMeasurement?.leakageSnrDb?.length === BANDS.length);
    console.log(`        STI ${d.estimated_sti_before} → ${d.estimated_sti_after} (${d.privacy_grade}) · tips ${d.tips.join(",")}`);

    const base = so.tuneState.profile;
    s.applyFeedback("piano_calmer");
    s.applyFeedback("speech_audible");
    const tu = lastOf(env, "TUNE_RESULT");
    const tp = tu?.tuneState.profile;
    check("2 rounds of feedback applied", tu?.tuneState.round === 2, tu?.tuneState.round);
    if (tp) {
      const direct = sti.rescoreProfile(s.currentMeasurement, tp, "counseling");
      check(
        "live rescore: STI/grade match rescoreProfile(measurement)",
        tp.diagnostics.estimated_sti_after === direct.estimated_sti_after && tp.diagnostics.privacy_grade === direct.privacy_grade,
        `${tp.diagnostics.estimated_sti_after} / ${tp.diagnostics.privacy_grade}`
      );
      check(
        "speech_audible raises masking & updates STI",
        tp.recommended.masking_level > base.recommended.masking_level &&
          tp.diagnostics.estimated_sti_after !== base.diagnostics.estimated_sti_after,
        `L ${base.recommended.masking_level}→${tp.recommended.masking_level}, STI ${base.diagnostics.estimated_sti_after}→${tp.diagnostics.estimated_sti_after}`
      );
      check("grade consistent with STI", tp.diagnostics.privacy_grade === sti.stiToPrivacyGrade(tp.diagnostics.estimated_sti_after));
      check("TUNE_RESULT message < 8 KB (2 profiles)", jsonBytes(tu) < 8192, `${jsonBytes(tu)} B`);
    }
    s.applyFeedback("perfect");
    check("perfect → done", lastOf(env, "TUNE_RESULT")?.tuneState.done === true);
  }
  check("tuning: buffers zeroed", s.areBuffersZeroed());
  s.abort();
  check("abort drops measurement & zeroes buffers", s.currentMeasurement === null && s.areBuffersZeroed());
  const errsBefore = env.inbox.filter((m) => m.type === "ERROR").length;
  s.applyFeedback("harsh");
  check("feedback after abort → ERROR", env.inbox.filter((m) => m.type === "ERROR").length === errsBefore + 1);
}

// ---------------------------------------------------------------------------
// 6. Safety / error / abort
// ---------------------------------------------------------------------------

{
  section("3. Safety, error & abort paths");
  {
    const env = makeSession();
    const ar = ambientStage(env, 0, new Float64Array(Math.round(5.2 * SR)));
    check("digitally silent ambient → isSteady === false", ar.msg?.type === "AMBIENT_RESULT" && ar.msg.isSteady === false);
    check("silent ambient: buffers zeroed", env.session.areBuffersZeroed());
  }
  {
    const env = makeSession();
    const s = env.session;
    ambientStage(env, 301);
    const sw = sweepStage(env, null, 0, (n) => ambientNoise(n, 302, AMBIENT_RMS * 4)).msg;
    check("noise-only sweep → isValid === false", sw?.type === "SWEEP_RESULT" && sw.isValid === false, `PMR ${sw?.delayPmr?.toFixed(1)}`);
    check("noise-only sweep: buffers zeroed", s.areBuffersZeroed());
    s.solve("single", 65);
    const err = lastOf(env, "ERROR");
    check("solve on invalid RIR → ERROR INVALID_RIR", err?.code === "INVALID_RIR" && !lastOf(env, "SOLVE_RESULT"), err?.code);
  }
  {
    const env = makeSession();
    const s = env.session;
    s.solve("single", 65);
    check("solve before measuring → ERROR", lastOf(env, "ERROR")?.code === "WORKER_FAIL");
    s.startCapture("leakage", 7.5);
    check("leakage before ambient → ERROR, no capture", env.inbox.filter((m) => m.type === "ERROR").length === 2 && s.activePhase === null);
    s.startCapture("ambient", Number.NaN);
    check("NaN duration rejected", env.inbox.filter((m) => m.type === "ERROR").length === 3 && s.activePhase === null);
    s.startCapture("sweep", 60);
    check("oversized capture clamped to 9.5 s bound", s.activePhase === "sweep");
    s.abort();
  }
  {
    const env = makeSession();
    const s = env.session;
    s.startCapture("sweep", SWEEP_SEC);
    const n = Math.round(3 * SR);
    const half = stream(env, ambientNoise(n, 401, AMBIENT_RMS), scale(SEQ.signal, 0.5).subarray(0, n), "SWEEP_RESULT");
    check("mid-capture: PCM present before abort (helper sanity)", half.msg === null && !s.areBuffersZeroed() && s.capturedSamples > 0, s.capturedSamples);
    s.abort();
    check("mid-capture abort() → areBuffersZeroed() === true", s.areBuffersZeroed());
    check("mid-capture abort() → activePhase null", s.activePhase === null);
    const after = stream(env, ambientNoise(8 * FRAME, 402, AMBIENT_RMS), null, "SWEEP_RESULT");
    check("packets after abort dropped & zeroed", after.msg === null && after.leakedPackets === 0 && s.areBuffersZeroed());
  }
  {
    const env = makeSession();
    const s = env.session;
    s.startCapture("ambient", 5.0);
    stream(env, ambientNoise(2 * SR, 501, AMBIENT_RMS), null, "AMBIENT_RESULT");
    s.dispose();
    check("mid-capture dispose() → areBuffersZeroed() === true", s.areBuffersZeroed() && s.activePhase === null);
    const n0 = env.inbox.length;
    s.startCapture("ambient", 5.0);
    s.solve("single", 65);
    check("disposed session is inert (no messages)", env.inbox.length === n0 && s.activePhase === null);
  }
  {
    const banned = [
      "fetch(",
      "WebSocket",
      "indexedDB",
      "IndexedDB",
      "localStorage",
      "sessionStorage",
      "XMLHttpRequest",
      "importScripts",
      "caches.",
      "MediaRecorder",
      "sendBeacon",
      "EventSource",
    ];
    for (const file of ["room-calibration.worker.ts", "RoomCalibrator.ts", "ltassProbePlayer.ts"]) {
      const src = fs.readFileSync(path.join(AUDIO_SRC, "calibration", file), "utf8");
      const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      const hits = banned.filter((b) => code.includes(b));
      check(`${file}: zero network / storage / recorder APIs`, hits.length === 0, hits.join(",") || "clean");
    }
    const src = fs.readFileSync(path.join(AUDIO_SRC, "calibration", "room-calibration.worker.ts"), "utf8");
    check("worker source: no webworker lib reference", !/reference\s+lib=["']webworker/.test(src));
    check("worker source: WorkerGlobalScope guard", /typeof WorkerGlobalScope !== "undefined"[\s\S]*self instanceof WorkerGlobalScope/.test(src));
  }
}

// ---------------------------------------------------------------------------
// 7. Worker hardening (C1, C2, M3, M7, buffer bound)
// ---------------------------------------------------------------------------

{
  section("4. Worker hardening");
  const flatLeak = (x) => convolve(x, makeRir({ rt60: 0.55, seed: 506, tailDb: -3 }));
  {
    // C1: muted phone — the leakage window holds ambient noise only.
    const env = makeSession();
    const s = env.session;
    ambientStage(env, 601);
    const rx = ambientNoise(Math.round(7.6 * SR), 602, AMBIENT_RMS);
    s.startCapture("leakage", 7.5);
    const lr = stream(env, rx, null, "LEAKAGE_RESULT").msg;
    check("silent Mode B leakage → LEAKAGE_RESULT", lr?.type === "LEAKAGE_RESULT", lr?.type);
    check("silent Mode B leakage → probeDetected === false", lr?.probeDetected === false, `max band ${lr?.maxBandSnrDb?.toFixed(2)} dB`);
    check("silent leakage: buffers zeroed", s.areBuffersZeroed());
    sweepStage(env, (x) => delay(convolve(x, makeRir({ rt60: 0.5, seed: 303, tailDb: -3 })), Math.round(0.01 * SR)), 603);
    s.solve("dual", REF_MASTER_VOLUME, "counseling");
    check("solve(dual) after undetected probe → ERROR, no SOLVE_RESULT", lastOf(env, "ERROR")?.code === "WORKER_FAIL" && !lastOf(env, "SOLVE_RESULT"));
  }
  {
    // A +1 dB (positive-part weighted) insulated room must still count as detected.
    const env = makeSession();
    ambientStage(env, 611);
    const lr = leakageStage(env, flatLeak, -47.5, 612, 1.0).msg;
    check("insulated room (+1 dB posWm) → probeDetected === true", lr?.probeDetected === true, `max band ${lr?.maxBandSnrDb?.toFixed(2)} dB`);
  }
  {
    // M7: clipped sweep.
    const env = makeSession();
    const s = env.session;
    ambientStage(env, 621);
    const rir = makeRir({ rt60: 0.5, seed: 303, tailDb: -3 });
    const sw = sweepStage(env, (x) => delay(convolve(x, rir), Math.round(0.01 * SR)), 622, (n) => {
      const mic = room(new Float64Array(n), (x) => x, n, 623);
      for (let i = 20000; i < 20040; i++) mic[i] = i % 2 ? 0.995 : -0.995;
      return mic;
    }).msg;
    check("clipped sweep (peak ≥ 0.99) → ERROR CLIPPING", sw?.type === "ERROR" && sw.code === "CLIPPING", sw?.message ?? sw?.type);
    check("clipped sweep: no SWEEP_RESULT & buffers zeroed", !lastOf(env, "SWEEP_RESULT") && s.areBuffersZeroed());
    ambientStage(env, 624);
    const rx = ambientNoise(Math.round(7.6 * SR), 625, AMBIENT_RMS);
    rx[30000] = 0.99;
    s.startCapture("leakage", 7.5);
    const lr = stream(env, rx, null, "LEAKAGE_RESULT").msg;
    check("clipped leakage → ERROR CLIPPING", lr?.type === "ERROR" && lr.code === "CLIPPING", lr?.type);
    check("clipped leakage: buffers zeroed", s.areBuffersZeroed());
  }
  {
    // refDual with 150 ms of leading silence (output-latency padding in the reference tap).
    const env = makeSession();
    const s = env.session;
    ambientStage(env, 631);
    const rir = makeRir({ rt60: 0.5, seed: 303, tailDb: -3 });
    const spk = (x) => delay(convolve(x, rir), Math.round(0.01 * SR));
    const lead = Math.round(0.15 * SR);
    const capSec = SWEEP_SEC + 0.15;
    const n = Math.round(capSec * SR) + 4 * FRAME;
    const ref = new Float64Array(n);
    ref.set(scale(SEQ.signal, REF_VOLUME_GAIN), lead);
    const mic = room(ref, spk, n, 632);
    s.startCapture("sweep", capSec);
    const sw = stream(env, mic, ref, "SWEEP_RESULT").msg;
    check("150 ms ref lead: sweep isValid", sw?.type === "SWEEP_RESULT" && sw.isValid === true, `PMR ${sw?.delayPmr?.toFixed(1)}`);
    check("150 ms ref lead: acoustic delay ≈ 10 ms (±3)", sw && Math.abs(sw.delayMs - 10) <= 3, sw?.delayMs);
    check("150 ms ref lead: buffers zeroed", s.areBuffersZeroed());
  }
  {
    // Bounded capture buffers: a 60 s request + 10 s of packets never exceeds 152,000 samples.
    const env = makeSession();
    const s = env.session;
    s.startCapture("sweep", 60);
    let maxFilled = 0;
    let results = 0;
    const total = Math.round(10 * SR);
    for (let off = 0; off < total; off += FRAME) {
      const pkt = new Float32Array(PACKET);
      for (let i = 0; i < PACKET; i++) pkt[i] = 0.01 * Math.sin(0.1 * (off + i));
      const before = env.inbox.length;
      s.pushPacket(pkt);
      maxFilled = Math.max(maxFilled, s.capturedSamples);
      results += env.inbox.slice(before).filter((m) => m.type === "SWEEP_RESULT" || m.type === "ERROR").length;
    }
    check("max-buffer clamp: captured ≤ 152,000 samples", maxFilled <= proto.CAL_CAPTURE_MAX_SAMPLES && maxFilled >= proto.CAL_CAPTURE_MAX_SAMPLES - FRAME, maxFilled);
    check("max-buffer clamp: exactly one stage result at the bound", results === 1, results);
    check("max-buffer clamp: buffers zeroed & capture closed", s.areBuffersZeroed() && s.activePhase === null && s.capturedSamples === 0);
  }
  {
    // M3: ABORT → wipe → ABORTED ack.
    const env = makeSession();
    const s = env.session;
    s.startCapture("ambient", 5.0);
    stream(env, ambientNoise(2 * SR, 641, AMBIENT_RMS), null, "AMBIENT_RESULT");
    check("pre-ABORT: PCM present (helper sanity)", !s.areBuffersZeroed());
    s.handleMessage({ type: "ABORT" });
    const last = env.inbox[env.inbox.length - 1];
    check("ABORT → ABORTED ack", last?.type === "ABORTED");
    check("ABORT → areBuffersZeroed() === true", s.areBuffersZeroed() && s.activePhase === null);
  }
  {
    // C2: unclamped referenceGainDb drives the coupling; referenceMasterVolume is the fallback.
    const env = makeSession();
    const s = env.session;
    ambientStage(env, 651);
    const rir = makeRir({ rt60: 0.5, seed: 303, tailDb: -3 });
    sweepStage(env, (x) => delay(convolve(x, rir), Math.round(0.01 * SR)), 652);
    s.solve("single", 100, "counseling", sti.masterVolumeDb(100) + 6);
    const m = s.currentMeasurement;
    check("SOLVE.referenceGainDb carried into the measurement", m?.referenceGainDb === sti.masterVolumeDb(100) + 6, m?.referenceGainDb);
    if (m) {
      const withGain = sti.measuredCouplingDb(m).rawDb;
      const fallback = sti.measuredCouplingDb({ ...m, referenceGainDb: undefined }).rawDb;
      check("referenceGainDb +6 dB beyond volume 100 → coupling exactly 6 dB lower", Math.abs(fallback - withGain - 6) < 1e-9, `${fallback.toFixed(2)} → ${withGain.toFixed(2)} dB`);
      const equiv = sti.measuredCouplingDb({ ...m, referenceMasterVolume: 65, referenceGainDb: sti.masterVolumeDb(65) }).rawDb;
      const legacy = sti.measuredCouplingDb({ ...m, referenceMasterVolume: 65, referenceGainDb: undefined }).rawDb;
      check("referenceGainDb = volDb(V) ≡ legacy referenceMasterVolume = V", Math.abs(equiv - legacy) < 1e-9);
    }
  }
}

// ---------------------------------------------------------------------------
// 8. RoomCalibrator lifecycle (mock host / Worker / mic / clock)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 6. Track B P0/P1 — Worker: pilot SNR, occupancy guard, Mode B 2-stage reference
// ---------------------------------------------------------------------------

{
  section("6. Track B Worker: pilot SNR, occupancy guard, Mode B 2-stage reference, tuner steps");
  const spk = (x) => delay(convolve(x, makeRir({ rt60: 0.5, seed: 61, tailDb: -6 })), Math.round(0.01 * SR));

  // Pilot SNR is only reported once an ambient floor exists (ambient-first ordering).
  {
    const env = makeSession();
    const before = pilotStage(env, spk, 601).r.msg;
    check("pilot before ambient → no snrDb (legacy)", before?.type === "PILOT_RESULT" && before.snrDb === undefined);
    const ar = ambientStage(env, 602).msg;
    check("steady ambient → speechDetected === false", ar?.type === "AMBIENT_RESULT" && ar.speechDetected === false && ar.isSteady === true);
    const after = pilotStage(env, spk, 603).r.msg;
    check(
      "pilot after ambient → finite overall & band SNR",
      after?.type === "PILOT_RESULT" && Number.isFinite(after.snrDb) && after.snrDb > 0 && Number.isFinite(after.minBandSnrDb),
      `${after?.snrDb?.toFixed(1)} dB (min band ${after?.minBandSnrDb?.toFixed(1)})`
    );
    // +12 dB of speaker coupling must raise the reported SNR by ≈ 12 dB (it drives the stop rule).
    const loud = pilotStage(env, (x) => scale(spk(x), 4), 603).r.msg;
    const dSnr = (loud?.snrDb ?? NaN) - (after?.snrDb ?? NaN);
    check("pilot SNR tracks level: +12 dB speaker → +12 ± 1.5 dB SNR", Math.abs(dSnr - 12) <= 1.5, `${loud?.snrDb?.toFixed(1)} dB (Δ ${dSnr.toFixed(2)})`);
    check("pilot SNR: buffers zeroed", env.session.areBuffersZeroed());
  }

  // Occupancy guard: clear syllabic speech is flagged; stationary / impulsive noise is not.
  {
    const n = Math.round(5.2 * SR);
    const fixtures = [
      ["speech-like syllables +20 dB", add(ambientNoise(n, 611, AMBIENT_RMS), syllabicSpeechLike(n, 612, AMBIENT_RMS * 10)), true],
      ["speech-like syllables +12 dB", add(ambientNoise(n, 613, AMBIENT_RMS), syllabicSpeechLike(n, 614, AMBIENT_RMS * 4)), true],
      ...[621, 622, 623, 624, 625].map((seed) => [`steady ambient seed ${seed}`, ambientNoise(n, seed, AMBIENT_RMS), false]),
      ["steady pink ×10 louder", pinkNoise(n, 626, AMBIENT_RMS * 10, KELLET), false],
      ["1 Hz clock ticks", add(ambientNoise(n, 627, AMBIENT_RMS), clickTrain(n, 1.0, 0.2)), false],
      ["single door slam", add(ambientNoise(n, 628, AMBIENT_RMS), (() => { const x = new Float64Array(n); const g = pinkNoise(Math.round(0.25 * SR), 629, 0.05, KELLET); x.set(g, Math.round(2 * SR)); return x; })()), false],
    ];
    for (const [name, mic, expect] of fixtures) {
      const env = makeSession();
      const ar = ambientStage(env, 0, mic).msg;
      const occ = analyzer.detectSpeechOccupancy(Float32Array.from(mic.subarray(0, 5 * SR)), SR);
      check(
        `occupancy: ${name} → speechDetected ${expect}`,
        ar?.type === "AMBIENT_RESULT" && ar.speechDetected === expect && env.session.areBuffersZeroed(),
        `range ${occ.envelopeRangeDb.toFixed(1)} dB, ${occ.onsetRate.toFixed(2)} onsets/s, seg ${(occ.meanSegmentSec * 1000).toFixed(0)} ms`
      );
    }
  }

  // Mode B 2-stage: leakage_ref → LEAKAGE_REF_RESULT → twoStage LEAKAGE_RESULT → solve.
  {
    const env = makeSession();
    const s = env.session;
    s.startCapture("leakage_ref", 6.0);
    check("leakage_ref before ambient → ERROR", lastOf(env, "ERROR")?.message?.includes("leakage_ref"));
    pilotStage(env, spk, 631);
    ambientStage(env, 632);
    const sw = sweepStage(env, spk, 633).msg;
    check("(sanity) sweep valid", sw?.isValid === true);
    // Phone 1 m from the kiosk: 3 s reference probe 0.8 s into a 6 s window.
    const refProbe = Float64Array.from(probe.generateLtassSpeechProbe({ durationSec: 3 }));
    const refRx = ambientNoise(Math.round(6.1 * SR), 634, AMBIENT_RMS);
    const refGain = dbToAmp(-12);
    for (let i = 0; i < refProbe.length; i++) refRx[Math.round(0.8 * SR) + i] += refGain * refProbe[i];
    s.startCapture("leakage_ref", 6.0);
    const rr = stream(env, refRx, null, "LEAKAGE_REF_RESULT");
    check("leakage_ref → LEAKAGE_REF_RESULT with valid bands", rr.msg?.type === "LEAKAGE_REF_RESULT" && rr.msg.validBands >= 10, `${rr.msg?.validBands} bands, max ${rr.msg?.maxRefSnrDb?.toFixed(1)} dB`);
    check("leakage_ref: buffers & packets zeroed", s.areBuffersZeroed() && rr.leakedPackets === 0);
    const lr = leakageStage(env, (x) => x, -32, 635, 1.0).msg;
    check("leakage after reference → twoStage === true, probeDetected", lr?.type === "LEAKAGE_RESULT" && lr.twoStage === true && lr.probeDetected === true, `max band ${lr?.maxBandSnrDb?.toFixed(1)} dB`);
    s.solve("dual", 65, "counseling", 0);
    const so = lastOf(env, "SOLVE_RESULT");
    check("2-stage Mode B → SOLVE_RESULT", !!so && profileBoundsOk(so.profile) && so.profile.mode === "dual");
    check("tuneState carries per-axis steps {0,0,0}", so && JSON.stringify(so.tuneState.axisSteps) === JSON.stringify({ masking: 0, warmth: 0, piano: 0 }));
    s.applyFeedback("speech_audible");
    s.applyFeedback("masking_softer");
    const tu = lastOf(env, "TUNE_RESULT")?.tuneState;
    check(
      "speech_audible (+0.55) then masking_softer (−0.35) → masking 0.2, 2 masking steps",
      tu && Math.abs(tu.axes.masking - 0.2) < 1e-9 && tu.axisSteps.masking === 2 && tu.round === 2,
      `masking ${tu?.axes.masking}, steps ${tu?.axisSteps?.masking}`
    );
    s.applyFeedback("boomy");
    const tu3 = lastOf(env, "TUNE_RESULT")?.tuneState;
    check("fresh axis in round 3 still gets η = 0.55", tu3 && Math.abs(tu3.axes.warmth + 0.55) < 1e-9 && tu3.done === true, tu3?.axes.warmth);
    s.handleMessage({ type: "ABORT" });
    check("abort after 2-stage → buffers zeroed, measurement dropped", s.areBuffersZeroed() && s.currentMeasurement === null);
    // A fresh ambient invalidates the stored reference → next leakage is single-stage.
    ambientStage(env, 636);
    const lr2 = leakageStage(env, (x) => x, -32, 637, 1.0).msg;
    check("new ambient clears the reference → twoStage === false", lr2?.type === "LEAKAGE_RESULT" && lr2.twoStage === false);
  }

  // Unknown feedback is rejected (no silent round consumption).
  {
    const base = lastOf((() => {
      const env = makeSession();
      pilotStage(env, spk, 641);
      ambientStage(env, 642);
      sweepStage(env, spk, 643);
      env.session.solve("single", 65, "counseling", 0);
      return env;
    })(), "SOLVE_RESULT").profile;
    const t = new tunerMod.PreferenceTuner(base);
    let threw = false;
    try {
      t.applyFeedback("louder_please");
    } catch {
      threw = true;
    }
    check("unknown feedback throws & round unchanged", threw && t.getState().round === 0);
  }
}

await runLifecycleTests();

async function runLifecycleTests() {
  section("5. RoomCalibrator lifecycle (mock host, fake Worker, fake mic, fake clock)");

  // ---- fake clock (only setTimeout / setInterval are faked; setImmediate stays real) ----
  const real = { setTimeout, clearTimeout, setInterval, clearInterval };
  const clock = { now: 0, seq: 0, timers: new Map() };
  globalThis.setTimeout = (fn, ms = 0, ...args) => {
    const id = ++clock.seq;
    clock.timers.set(id, { at: clock.now + Math.max(0, Number(ms) || 0), fn: () => fn(...args), every: 0 });
    return id;
  };
  globalThis.setInterval = (fn, ms = 0, ...args) => {
    const id = ++clock.seq;
    const every = Math.max(1, Number(ms) || 1);
    clock.timers.set(id, { at: clock.now + every, fn: () => fn(...args), every });
    return id;
  };
  globalThis.clearTimeout = (id) => clock.timers.delete(id);
  globalThis.clearInterval = (id) => clock.timers.delete(id);
  const flush = async () => {
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
  };
  async function advance(ms) {
    const end = clock.now + ms;
    for (;;) {
      await flush();
      let nextId = null;
      let next = null;
      for (const [id, t] of clock.timers) if (t.at <= end && (!next || t.at < next.at)) [nextId, next] = [id, t];
      if (!next) break;
      clock.now = next.at;
      if (next.every) next.at += next.every;
      else clock.timers.delete(nextId);
      next.fn();
    }
    clock.now = end;
    await flush();
  }

  // ---- fake WebAudio ----
  const param = () => ({
    value: 1,
    setValueAtTime() {},
    linearRampToValueAtTime() {},
    cancelScheduledValues() {},
    cancelAndHoldAtTime() {},
    setTargetAtTime() {},
  });
  const fakeNode = (name) => ({
    name,
    gain: param(),
    connections: [],
    disconnects: [],
    connect(dst, o, i) {
      this.connections.push([dst, o, i]);
    },
    disconnect(...args) {
      this.disconnects.push(args);
    },
  });
  const bufferRates = [];
  const makeCtx = () => ({
    state: "running",
    sampleRate: 48000,
    get currentTime() {
      return clock.now / 1000;
    },
    resume: async () => {},
    audioWorklet: { addModule: async () => {} },
    destination: fakeNode("ctx.destination"),
    createGain: () => fakeNode("gain"),
    createMediaStreamSource: () => fakeNode("micSource"),
    createBuffer: (ch, len, sr) => {
      bufferRates.push(sr);
      return { sampleRate: sr, length: len, duration: len / sr, getChannelData: () => new Float32Array(len) };
    },
    createBufferSource: () => ({ buffer: null, onended: null, connect() {}, disconnect() {}, start() {}, stop() {} }),
  });
  const workletNodes = [];
  globalThis.AudioWorkletNode = class {
    constructor() {
      this.port = { postMessage() {}, close() {} };
      this.onprocessorerror = null;
      workletNodes.push(this);
    }
    connect() {}
    disconnect() {}
  };

  // ---- fake Worker ----
  let workerBehavior = {};
  const workers = [];
  globalThis.Worker = class {
    constructor() {
      this.posted = [];
      this.terminated = false;
      this.terminatedAt = null;
      this.onmessage = null;
      this.behavior = workerBehavior;
      this.pilotIdx = 0;
      workers.push(this);
    }
    reply(m, delayMs = 0) {
      const send = () => {
        if (!this.terminated) this.onmessage?.({ data: m });
      };
      if (delayMs > 0) setTimeout(send, delayMs);
      else queueMicrotask(send);
    }
    postMessage(msg) {
      this.posted.push(msg);
      if (this.terminated) return;
      const b = this.behavior;
      switch (msg.type) {
        case "INIT":
          this.reply({ type: "READY" });
          break;
        case "START_CAPTURE": {
          const ms = msg.durationSec * 1000;
          if (msg.phase === "pilot") {
            // Realistic kiosk levels: −70 dB mean-square ≈ 53 dB SPL (ESS ≈ 62 dB SPL) at 30 dB SNR.
            const seq = b.pilots ?? [{ peakAbs: 0.01, rmsDb: -70, snrDb: 30 }];
            const r = seq[Math.min(this.pilotIdx++, seq.length - 1)];
            this.reply({ type: "PILOT_RESULT", ...r }, ms);
          } else if (msg.phase === "ambient") {
            this.reply(
              { type: "AMBIENT_RESULT", overallDb: -60, stationarityStdDb: 0.5, isSteady: true, speechDetected: b.speechDetected === true },
              ms + (b.ambientExtraMs ?? 0)
            );
          } else if (msg.phase === "leakage_ref") {
            this.reply({ type: "LEAKAGE_REF_RESULT", validBands: b.refValidBands ?? 12, maxRefSnrDb: 30 }, ms);
          } else if (msg.phase === "sweep") {
            this.reply({ type: "SWEEP_RESULT", delayMs: 10, delayPmr: 40, isBluetooth: false, roomRt60Sec: 0.5, thdPercent: 1, isValid: true }, ms);
          } else if (msg.phase === "leakage") {
            const det = b.probeDetected ?? true;
            this.reply({ type: "LEAKAGE_RESULT", hasLeakageData: true, probeDetected: det, maxBandSnrDb: det ? 9 : 0.4 }, ms);
          }
          break;
        }
        case "SOLVE": {
          const profile = { id: "draft" };
          this.reply({ type: "SOLVE_RESULT", profile, tuneState: { profile, round: 0 }, solveMs: 1 });
          break;
        }
        case "ABORT":
          if (b.ackAbort !== false) this.reply({ type: "ABORTED" });
          break;
      }
    }
    terminate() {
      this.terminated = true;
      this.terminatedAt = clock.now;
    }
  };

  // ---- fake mic / document / window ----
  const mic = { calls: 0, deny: false, hideOnGrant: false, tracks: [] };
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  globalThis.document = doc;
  globalThis.window = new EventTarget();
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          mic.calls++;
          if (mic.deny) throw Object.assign(new Error("Permission denied"), { name: "NotAllowedError" });
          if (mic.hideOnGrant) doc.visibilityState = "hidden"; // the prompt backgrounded the tab
          const t = { enabled: true, stopped: false, onended: null, stop() { this.stopped = true; } };
          mic.tracks.push(t);
          return { getTracks: () => [t], getAudioTracks: () => [t] };
        },
      },
    },
  });

  // ---- mock host (CloudMaskEngine lease semantics) ----
  function makeHost(opts = {}) {
    const h = {
      log: [],
      lease: 0,
      active: null,
      tap: fakeNode("ceilingTrim"),
      suspendMs: opts.suspendMs ?? 0,
      resumeMs: opts.resumeMs ?? 0,
      async suspendForCalibration() {
        const leaseToken = ++h.lease; // issued synchronously, like the engine
        h.active = leaseToken;
        h.log.push(`suspend:${leaseToken}`);
        if (h.suspendMs) await new Promise((r) => setTimeout(r, h.suspendMs));
        return { ctx: makeCtx(), destination: fakeNode("masterGain"), referenceTap: h.tap, masterVolume: opts.masterVolume ?? 60, leaseToken };
      },
      async resumeAfterCalibration(token) {
        if (token !== undefined && token !== h.active) {
          h.log.push(`resume-ignored:${token}`);
          return;
        }
        h.active = null;
        h.log.push(`resume:${token}`);
        if (h.resumeMs) await new Promise((r) => setTimeout(r, h.resumeMs));
        h.log.push(`resumed:${token}`);
      },
      setCalibrationPreview(m) {
        h.log.push(`preview:${typeof m === "string" ? m : "profile"}`);
      },
    };
    return h;
  }

  const { RoomCalibrator, MEASUREMENT_LEASE_MAX_MS, TUNING_DRAFT_TTL_MS, STAGE_DEADLINES_MS } = await imp("calibration/RoomCalibrator");
  function makeCal(host, cbOpts = {}, timing) {
    const rec = { stages: [], errors: [], drafts: 0, details: [] };
    const cal = new RoomCalibrator(host, {
      onStatus: (stage, _p, detail) => {
        if (rec.stages[rec.stages.length - 1] !== stage) rec.stages.push(stage);
        if (detail) rec.details.push(`${stage}:${detail}`);
        if (cbOpts.throwOn === stage) throw new Error("host UI callback failure");
      },
      onDraftReady: () => rec.drafts++,
      onTuneUpdate: () => {},
      onError: (code, message) => {
        rec.errors.push({ code, message });
        if (cbOpts.throwOnError) throw new Error("host onError failure");
      },
    }, timing);
    return { cal, rec };
  }
  const reset = (behavior = {}) => {
    workerBehavior = behavior;
    mic.deny = false;
    mic.hideOnGrant = false;
    doc.visibilityState = "visible";
  };
  const lastWorker = () => workers[workers.length - 1];
  const posted = (w, type, phase) => w.posted.filter((m) => m.type === type && (!phase || m.phase === phase));
  const micOpen = () => mic.tracks.some((t) => !t.stopped);

  try {
    {
      // Happy path Mode A → preview → commit; reference tap, ctx-rate probes, referenceGainDb.
      reset();
      const host = makeHost({ masterVolume: 60 });
      const { cal, rec } = makeCal(host);
      void cal.start("single", { clinicCategory: "counseling" });
      await advance(20_000);
      const w = lastWorker();
      check("Mode A reaches preview_ab_tuning with a draft", cal.stage === "preview_ab_tuning" && rec.drafts === 1, rec.stages.join("→"));
      check("mic released before SOLVE / preview", !micOpen() && cal.isMicActive === false);
      const node = workletNodes[workletNodes.length - 1];
      check("worklet input 1 tapped from host.referenceTap (post-limiter)", host.tap.connections.some(([dst, o, i]) => dst === node && o === 0 && i === 1));
      check(
        "reference tap released with a targeted disconnect only (engine output untouched)",
        host.tap.disconnects.length === 1 && host.tap.disconnects[0][0] === node && host.tap.disconnects[0][2] === 1
      );
      check("all probe buffers rendered at ctx.sampleRate (48 kHz)", bufferRates.length >= 2 && bufferRates.every((r) => r === 48000), [...new Set(bufferRates)].join(","));
      const solve = posted(w, "SOLVE")[0];
      const expectGain = 20 * Math.log10(Math.pow(60 / 100, 1.4));
      check("SOLVE.referenceGainDb = volDb(60) + pilot 0 dB", solve && Math.abs(solve.referenceGainDb - expectGain) < 1e-9, solve?.referenceGainDb);
      check("host lease 1 resumed with its token", host.log.includes("resume:1") && host.active === null, host.log.join(" "));
      const profile = cal.commit();
      check("commit() returns the draft & stage applied", profile?.id === "draft" && cal.stage === "applied");
      await advance(10);
      check("commit(): Worker wiped (ABORT) then terminated", posted(w, "ABORT").length === 1 && w.terminated);
      check("commit() again → null", cal.commit() === null);
    }
    {
      // C2: pilot +6 dB boost at volume 100 → referenceGainDb exceeds volDb(100) (unclamped).
      // (SNR 10 dB → raise 6 dB within the SPL headroom; SNR 30 dB → stop.)
      reset({ pilots: [{ peakAbs: 0.01, rmsDb: -75, snrDb: 10 }, { peakAbs: 0.02, rmsDb: -69, snrDb: 30 }] });
      const host = makeHost({ masterVolume: 100 });
      const { cal } = makeCal(host);
      void cal.start("single");
      await advance(25_000);
      const solve = posted(lastWorker(), "SOLVE")[0];
      check("C2: referenceGainDb = +6 dB at volume 100 (not clamped)", solve && Math.abs(solve.referenceGainDb - 6) < 1e-9 && solve.referenceMasterVolume === 100, `${solve?.referenceGainDb} dB / V ${solve?.referenceMasterVolume}`);
      await cal.abort();
    }
    {
      // Mic denied → error, host restored, Worker torn down, no mic.
      reset();
      mic.deny = true;
      const host = makeHost();
      const { cal, rec } = makeCal(host);
      const tracksBefore = mic.tracks.length;
      await Promise.all([cal.start("single"), advance(1000)]);
      await advance(500);
      check("mic denied → stage error MIC_DENIED", cal.stage === "error" && rec.errors[0]?.code === "MIC_DENIED", rec.errors[0]?.code);
      check("mic denied → host resumed with lease", host.log.includes("resume:1") && host.active === null, host.log.join(" "));
      check("mic denied → Worker terminated, no capture, no track", lastWorker().terminated && posted(lastWorker(), "START_CAPTURE").length === 0 && mic.tracks.length === tracksBefore);
    }
    {
      // M1: tab hidden while the permission prompt was up (no visibilitychange event).
      reset();
      mic.hideOnGrant = true;
      const host = makeHost();
      const { cal, rec } = makeCal(host);
      void cal.start("single");
      await advance(2000);
      check("hidden after getUserMedia → cancelled (ABORTED)", cal.stage === "cancelled" && rec.errors[0]?.code === "ABORTED", rec.errors[0]?.code);
      check("hidden after getUserMedia → track stopped, no capture", !micOpen() && posted(lastWorker(), "START_CAPTURE").length === 0);
      check("hidden after getUserMedia → host resumed", host.active === null && host.log.includes("resume:1"));
    }
    {
      // Double abort shares one teardown and never resolves before the host restore.
      reset();
      const host = makeHost({ resumeMs: 300 });
      const { cal } = makeCal(host);
      void cal.start("single");
      await advance(500);
      check("(sanity) capture running before abort", cal.stage === "measuring_ambient" && micOpen(), cal.stage);
      const p1 = cal.abort();
      const p2 = cal.abort();
      let done1 = false;
      let done2 = false;
      p1.then(() => (done1 = true));
      p2.then(() => (done2 = true));
      check("double abort() returns the same teardown promise", p1 === p2);
      check("abort: mic released synchronously", !micOpen() && cal.stage === "cancelled");
      await advance(100);
      check("double abort: not resolved while host restore in flight", !done1 && !done2 && !host.log.includes("resumed:1"));
      await advance(400);
      check("double abort: both resolve after host restore", done1 && done2 && host.log.includes("resumed:1"));
    }
    {
      // C3 (a): quick retry waits for the in-flight teardown before suspending the host again.
      reset();
      const host = makeHost({ resumeMs: 300 });
      const { cal, rec } = makeCal(host);
      void cal.start("single");
      await advance(500);
      void cal.abort();
      void cal.start("single");
      await advance(20_000);
      const iResumed = host.log.indexOf("resumed:1");
      const iSuspend2 = host.log.indexOf("suspend:2");
      check("C3 retry: suspend #2 only after resume #1 completed", iResumed >= 0 && iSuspend2 > iResumed, host.log.join(" "));
      check("C3 retry: session 2 reaches preview", cal.stage === "preview_ab_tuning" && rec.drafts === 1, cal.stage);
      await cal.abort();
    }
    {
      // C3 (b): abort during a slow suspend; the stale continuation's restore must be ignored.
      reset();
      const host = makeHost({ suspendMs: 200 });
      const { cal } = makeCal(host);
      void cal.start("single");
      await advance(10);
      await cal.abort();
      host.suspendMs = 0;
      void cal.start("single");
      await advance(5);
      check("(sanity) session 2 holds lease 2", host.active === 2, host.log.join(" "));
      await advance(400);
      check("C3 stale lease: session 1's late restore ignored", host.log.includes("resume-ignored:1") && !host.log.includes("resume:1"), host.log.join(" "));
      check("C3 stale lease: host still suspended for session 2", host.active === 2 && cal.isActive && cal.isMicActive, cal.stage);
      await cal.abort();
      check("C3 stale lease: session 2 abort restores lease 2", host.active === null && host.log.includes("resume:2"));
    }
    {
      // track.onended mid-capture.
      reset();
      const host = makeHost();
      const { cal, rec } = makeCal(host);
      void cal.start("single");
      await advance(3000);
      check("(sanity) ambient stage reached", cal.stage === "measuring_ambient", cal.stage);
      mic.tracks[mic.tracks.length - 1].onended?.();
      await advance(500);
      check("track.onended → error NO_SIGNAL", cal.stage === "error" && rec.errors[0]?.code === "NO_SIGNAL", rec.errors[0]?.code);
      check("track.onended → mic released, Worker terminated, host restored", !micOpen() && lastWorker().terminated && host.active === null);
      check("commit() after abort → null", cal.commit() === null);
    }
    {
      // Mode B: mic muted during placement (M2), muted phone → NO_SIGNAL (C1).
      reset({ probeDetected: false });
      const host = makeHost();
      const { cal, rec } = makeCal(host);
      void cal.start("dual");
      await advance(20_000);
      const track = mic.tracks[mic.tracks.length - 1];
      check("Mode B awaiting_room_placement", cal.stage === "awaiting_room_placement", cal.stage);
      check("M2: mic track disabled while awaiting placement", track.enabled === false && !track.stopped);
      check("startLeakageCapture() → true", cal.startLeakageCapture() === true);
      check("M2: mic track re-enabled for leakage", track.enabled === true);
      await advance(10_000);
      check("C1: muted phone → error NO_SIGNAL (no A+)", cal.stage === "error" && rec.errors[0]?.code === "NO_SIGNAL" && /silent mode/.test(rec.errors[0]?.message ?? ""), rec.errors[0]?.message);
      check("C1: no SOLVE was requested", posted(lastWorker(), "SOLVE").length === 0);
      check("C1: mic released & host restored", !micOpen() && host.active === null);
    }
    {
      // Mode B with a detected probe solves normally.
      reset({ probeDetected: true });
      const host = makeHost();
      const { cal } = makeCal(host);
      void cal.start("dual");
      await advance(20_000);
      cal.startLeakageCapture();
      await advance(10_000);
      check("Mode B detected probe → preview_ab_tuning", cal.stage === "preview_ab_tuning", cal.stage);
      await cal.abort();
      check("abort in preview → preview reset to off", host.log[host.log.length - 1] === "preview:off" || host.log.includes("preview:off"));
    }
    {
      // C-C4: 60 s local placement deadline (replaces the single 120 s session TTL).
      reset();
      const host = makeHost();
      const { cal, rec } = makeCal(host);
      void cal.start("dual");
      await advance(20_000);
      check("(sanity) parked in awaiting_room_placement", cal.stage === "awaiting_room_placement");
      const enteredAt = 20_000 - 3_900; // placement is entered ≈ 16.1 s after start()
      await advance(STAGE_DEADLINES_MS.awaiting_room_placement - 2_000 - (20_000 - enteredAt));
      check("placement: still parked just before 60 s", cal.stage === "awaiting_room_placement", cal.stage);
      await advance(4_000);
      check(
        "placement 60 s deadline → error TIMEOUT",
        cal.stage === "error" && rec.errors[0]?.code === "TIMEOUT" && /awaiting_room_placement/.test(rec.errors[0]?.message ?? ""),
        rec.errors[0]?.message
      );
      check("placement deadline → mic released & host restored", !micOpen() && host.active === null);
    }
    {
      // M3: terminate waits for the ABORTED ack (≤ 150 ms).
      reset({ ackAbort: false });
      const host = makeHost();
      const { cal } = makeCal(host);
      void cal.start("single");
      await advance(500);
      const w = lastWorker();
      const t0 = clock.now;
      const p = cal.abort();
      await advance(100);
      check("M3: no ack → Worker still alive at 100 ms", !w.terminated);
      await advance(100);
      await p;
      check("M3: no ack → terminated at 150 ms", w.terminated && w.terminatedAt - t0 === 150, w.terminatedAt - t0);
      reset();
      void cal.start("single");
      await advance(500);
      const w2 = lastWorker();
      const t1 = clock.now;
      await Promise.all([cal.abort(), advance(1)]);
      check("M3: ABORTED ack → terminated immediately", w2.terminated && w2.terminatedAt - t1 <= 1, w2.terminatedAt - t1);
    }
    {
      // pagehide + throwing host callbacks never skip the host restore.
      reset();
      const host = makeHost();
      const { cal } = makeCal(host, { throwOn: "cancelled", throwOnError: true });
      void cal.start("single");
      await advance(2000);
      globalThis.window.dispatchEvent(new Event("pagehide"));
      await advance(500);
      check("pagehide → cancelled", cal.stage === "cancelled");
      check("throwing onStatus/onError → host restore still ran", host.active === null && host.log.includes("resume:1") && !micOpen());
    }
    {
      // visibilitychange to hidden mid-capture.
      reset();
      const host = makeHost();
      const { cal } = makeCal(host);
      void cal.start("single");
      await advance(3000);
      doc.visibilityState = "hidden";
      doc.dispatchEvent(new Event("visibilitychange"));
      await advance(500);
      check("visibilitychange(hidden) mid-capture → cancelled, mic released", cal.stage === "cancelled" && !micOpen() && host.active === null);
    }
    // =====================================================================
    // 7. Track B P0/P1 lifecycle
    // =====================================================================
    section("7. Track B lifecycle: occupancy, 70 dBA pilot cap, lease vs draft, stage deadlines, placement gate");
    const volDb60 = 20 * Math.log10(Math.pow(60 / 100, 1.4));
    const splOf = (rmsDb) => rmsDb + 10 * Math.log10(2) + 26 + 94; // −26 dBFS @ 94 dB SPL
    const ESS_OVER_PILOT = 20 * Math.log10(0.25 / Math.SQRT2) + 24;
    {
      // Ambient-first: no probe sound before the occupancy check.
      reset();
      const host = makeHost();
      const { cal } = makeCal(host);
      const rates0 = bufferRates.length;
      void cal.start("single");
      await advance(5_200);
      check("ambient runs first, before any probe is rendered", cal.stage === "measuring_ambient" && bufferRates.length === rates0, `${cal.stage}, ${bufferRates.length - rates0} buffers`);
      await advance(15_000);
      const phases = posted(lastWorker(), "START_CAPTURE").map((m) => m.phase).join(",");
      check("capture order ambient → pilot → sweep", phases === "ambient,pilot,sweep", phases);
      const expSpl = splOf(-70) + ESS_OVER_PILOT;
      check("estimatedProbeSplDb = pilot SPL + ESS offset ≤ 70 dB", Math.abs(cal.estimatedProbeSplDb - expSpl) < 1e-6 && cal.estimatedProbeSplDb <= 70, cal.estimatedProbeSplDb);
      await cal.abort();
    }
    {
      // Occupancy guard → OCCUPIED_ROOM, nothing played.
      reset({ speechDetected: true });
      const host = makeHost();
      const { cal, rec } = makeCal(host);
      const rates0 = bufferRates.length;
      void cal.start("single");
      await advance(6_000);
      const w = lastWorker();
      check("speech during ambient → error OCCUPIED_ROOM", cal.stage === "error" && rec.errors[0]?.code === "OCCUPIED_ROOM", rec.errors[0]?.message);
      check("OCCUPIED_ROOM: no pilot captured, no probe rendered", posted(w, "START_CAPTURE", "pilot").length === 0 && bufferRates.length === rates0);
      check("OCCUPIED_ROOM: mic released, Worker wiped+terminated, host restored", !micOpen() && w.terminated && posted(w, "ABORT").length === 1 && host.active === null);
    }
    {
      // > 70 dBA → immediate attenuation by the exact excess (+1 dB margin), then accepted.
      reset({ pilots: [{ peakAbs: 0.05, rmsDb: -50, snrDb: 40 }, { peakAbs: 0.01, rmsDb: -63, snrDb: 30 }] });
      const host = makeHost({ masterVolume: 60 });
      const { cal } = makeCal(host);
      void cal.start("single");
      await advance(25_000);
      const w = lastWorker();
      const cut = Math.ceil(splOf(-50) + ESS_OVER_PILOT - 70 + 1);
      const solve = posted(w, "SOLVE")[0];
      check("SPL > 70 → pilot attenuated, session continues to preview", cal.stage === "preview_ab_tuning" && posted(w, "START_CAPTURE", "pilot").length === 2, cal.stage);
      check(`SPL cut = ${cut} dB applied to the ESS (referenceGainDb = volDb − cut)`, solve && Math.abs(solve.referenceGainDb - (volDb60 - cut)) < 1e-9, solve?.referenceGainDb);
      check("accepted probe SPL ≤ 70 dB", cal.estimatedProbeSplDb <= 70, cal.estimatedProbeSplDb);
      await cal.abort();
    }
    {
      // Cannot get under 70 dBA → SAFETY_SPL_EXCEEDED, no sweep.
      reset({ pilots: [{ peakAbs: 0.05, rmsDb: -40, snrDb: 50 }] });
      const host = makeHost();
      const { cal, rec } = makeCal(host);
      void cal.start("single");
      await advance(15_000);
      const w = lastWorker();
      check("persistent > 70 dBA → error SAFETY_SPL_EXCEEDED", cal.stage === "error" && rec.errors[0]?.code === "SAFETY_SPL_EXCEEDED", rec.errors[0]?.message);
      check("SAFETY_SPL_EXCEEDED: no sweep, mic released, host restored", posted(w, "START_CAPTURE", "sweep").length === 0 && !micOpen() && host.active === null);
    }
    {
      // SNR ≥ 25 dB → never raised.
      reset({ pilots: [{ peakAbs: 0.01, rmsDb: -80, snrDb: 26 }] });
      const host = makeHost({ masterVolume: 60 });
      const { cal } = makeCal(host);
      void cal.start("single");
      await advance(20_000);
      const w = lastWorker();
      const solve = posted(w, "SOLVE")[0];
      check("SNR ≥ 25 dB → single pilot, no boost", posted(w, "START_CAPTURE", "pilot").length === 1 && solve && Math.abs(solve.referenceGainDb - volDb60) < 1e-9, solve?.referenceGainDb);
      await cal.abort();
    }
    {
      // Low SNR: the raise is limited by the SPL headroom, never past 70 dB.
      reset({ pilots: [{ peakAbs: 0.01, rmsDb: -66, snrDb: 15 }, { peakAbs: 0.01, rmsDb: -62.95, snrDb: 18 }] });
      const host = makeHost({ masterVolume: 60 });
      const { cal } = makeCal(host);
      void cal.start("single");
      await advance(20_000);
      const w = lastWorker();
      const solve = posted(w, "SOLVE")[0];
      const boost = (solve?.referenceGainDb ?? NaN) - volDb60;
      const headroom = 70 - 1 - (splOf(-66) + ESS_OVER_PILOT);
      check("SNR < 25 → raised only by the SPL headroom (< 6 dB step)", Math.abs(boost - headroom) < 1e-9 && boost < 6, `${boost.toFixed(2)} dB (headroom ${headroom.toFixed(2)})`);
      check("…then stops at the cap (2 pilots) with probe SPL ≤ 70", posted(w, "START_CAPTURE", "pilot").length === 2 && cal.estimatedProbeSplDb <= 70, cal.estimatedProbeSplDb);
      await cal.abort();
    }
    {
      // No headroom and SNR < 10 dB → NO_SIGNAL (never louder than 70 dBA to "find" the speaker).
      reset({ pilots: [{ peakAbs: 0.01, rmsDb: -62.95, snrDb: 5 }] });
      const host = makeHost();
      const { cal, rec } = makeCal(host);
      void cal.start("single");
      await advance(12_000);
      check("SNR 5 dB at the safe maximum → NO_SIGNAL", cal.stage === "error" && rec.errors[0]?.code === "NO_SIGNAL", rec.errors[0]?.message);
    }
    {
      // awaiting_mic 30 s local deadline (slow host suspend, server-independent).
      reset();
      const host = makeHost({ suspendMs: 40_000 });
      const { cal, rec } = makeCal(host);
      const calls0 = mic.calls;
      void cal.start("single");
      await advance(29_000);
      check("(sanity) still awaiting_mic at 29 s", cal.stage === "awaiting_mic", cal.stage);
      await advance(2_000);
      check("awaiting_mic 30 s deadline → TIMEOUT", cal.stage === "error" && rec.errors[0]?.code === "TIMEOUT" && /awaiting_mic/.test(rec.errors[0]?.message ?? ""), rec.errors[0]?.message);
      await advance(10_000);
      check("awaiting_mic deadline: mic never opened, late suspend restored", mic.calls === calls0 && host.active === null && host.log.includes("resume:1"), host.log.join(" "));
    }
    {
      // measuring_ambient 12 s local deadline.
      reset({ ambientExtraMs: 8_000 });
      const host = makeHost();
      const { cal, rec } = makeCal(host);
      void cal.start("single");
      await advance(11_500);
      check("(sanity) ambient still running at 11.5 s", cal.stage === "measuring_ambient", cal.stage);
      await advance(1_000);
      check("measuring_ambient 12 s deadline → TIMEOUT, mic released", cal.stage === "error" && /measuring_ambient/.test(rec.errors[0]?.message ?? "") && !micOpen(), rec.errors[0]?.message);
    }
    {
      // Placement mic gate around the Mode B step-B1 1 m reference capture.
      reset();
      const host = makeHost();
      const { cal, rec } = makeCal(host);
      void cal.start("dual");
      await advance(20_000);
      const track = mic.tracks[mic.tracks.length - 1];
      check("placement: mic gated (track.enabled = false)", cal.stage === "awaiting_room_placement" && track.enabled === false && !track.stopped);
      const refP = cal.startReferenceCapture();
      check("reference capture: gate opened synchronously", track.enabled === true);
      check("startLeakageCapture() refused while the reference runs", cal.startLeakageCapture() === false);
      let refOk = null;
      refP.then((v) => (refOk = v));
      await advance(6_500);
      check("reference → resolves true, gate closed again", refOk === true && track.enabled === false && cal.stage === "awaiting_room_placement", `${refOk} / enabled ${track.enabled}`);
      check("reference posted leakage_ref (6 s) + reference_ok status", posted(lastWorker(), "START_CAPTURE", "leakage_ref")[0]?.durationSec === 6 && rec.details.includes("awaiting_room_placement:reference_ok"));
      check("startLeakageCapture() → true, gate re-opened", cal.startLeakageCapture() === true && track.enabled === true);
      await advance(10_000);
      check("Mode B with reference → preview_ab_tuning", cal.stage === "preview_ab_tuning", cal.stage);
      await cal.abort();
    }
    {
      // Weak reference (0 valid bands) → false, session continues single-stage.
      reset({ refValidBands: 0 });
      const host = makeHost();
      const { cal } = makeCal(host);
      void cal.start("dual");
      await advance(20_000);
      let refOk = null;
      cal.startReferenceCapture().then((v) => (refOk = v));
      await advance(6_500);
      check("weak reference → false, still awaiting placement", refOk === false && cal.stage === "awaiting_room_placement", cal.stage);
      await cal.abort();
    }
    {
      // ② 10 min tuning draft: not renewed by taps; ① lease cleared once the mic is released.
      reset();
      const host = makeHost();
      const { cal, rec } = makeCal(host);
      void cal.start("single");
      await advance(20_000);
      check("(sanity) draft preview", cal.stage === "preview_ab_tuning");
      cal.applyFeedback("harsh");
      cal.preview("bypass");
      await advance(MEASUREMENT_LEASE_MAX_MS);
      check("draft survives past the 180 s lease and the old 120 s TTL", cal.stage === "preview_ab_tuning", cal.stage);
      await advance(TUNING_DRAFT_TTL_MS - MEASUREMENT_LEASE_MAX_MS - 20_000 - 1_000);
      check("draft still alive just before 10 min", cal.stage === "preview_ab_tuning", cal.stage);
      await advance(20_000);
      check("10 min draft TTL → TIMEOUT", cal.stage === "error" && rec.errors[0]?.code === "TIMEOUT" && /draft/i.test(rec.errors[0]?.message ?? ""), rec.errors[0]?.message);
      check("draft TTL → preview off, Worker terminated", host.log.includes("preview:off") && lastWorker().terminated);
    }
    {
      // ① measurement lease hard cap (custom 8 s lease to exercise the watchdog).
      reset();
      const host = makeHost();
      const { cal, rec } = makeCal(host, {}, { measurementLeaseMs: 8_000 });
      void cal.start("single");
      await advance(9_000);
      check("measurement lease expiry → TIMEOUT, mic released, host restored", cal.stage === "error" && /lease/i.test(rec.errors[0]?.message ?? "") && !micOpen() && host.active === null, rec.errors[0]?.message);
    }
    {
      // visibilitychange in a mic-OFF stage (tuning draft) also aborts.
      reset();
      const host = makeHost();
      const { cal } = makeCal(host);
      void cal.start("single");
      await advance(20_000);
      doc.visibilityState = "hidden";
      doc.dispatchEvent(new Event("visibilitychange"));
      await advance(500);
      check("visibilitychange(hidden) during preview_ab_tuning → cancelled", cal.stage === "cancelled" && host.log.includes("preview:off"));
    }
  } finally {
    Object.assign(globalThis, real);
  }
}

console.log(`\n${failed === 0 ? "ALL PASS" : "FAILURES"}: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
