#!/usr/bin/env node
/**
 * CloudMask local voice-AI synthetic benchmark (docs/LOCAL_VOICE_AI_DESIGN.md §8.1).
 *
 *   T1–T6  open-loop self-runaway / detection / distractor / volume-step scenarios
 *   T7     CLOSED LOOP boost → masker → room → mic: silence, speech-then-silence, echo-path change
 *   T8     420 ms Bluetooth delay (0–500 ms GCC-PHAT range): delay tracking, hint, detection
 *   T9     BoostController units: hangover without floor, boostCap, stuck-boost safety reset
 *   T10    "ai-degraded" (NLMS bypass + 2 dB cap)
 *   T11    reverberant waiting room (RT60 0.85 s, 96 ms echo tail): RT60-adaptive NLMS (8 taps)
 *   T12    +50 ppm render/capture clock drift (echo 20 → 23 ms over 60 s): fractional drift tracking
 *
 * Runs the REAL production pipeline — `VoiceAiPipeline` from voice-ai.worker.ts
 * (EchoSuppressor → Gate 0 → SileroVadDetector(silero_vad_v5.onnx, onnxruntime-web WASM) →
 * BoostController) — frame by frame (512 samples @ 16 kHz) on deterministic synthetic acoustics.
 *
 * The TypeScript sources are transpiled (typescript.transpileModule, no type-check) into
 * frontend/node_modules/.cache/voice_ai_benchmark/*.mjs so Node can import them unchanged.
 *
 *   node frontend/tests/voice_ai_benchmark/run_benchmark.mjs [--json out.json] [--only T3,T4]
 *
 * Exit code 0 only when every scenario passes.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  SR,
  addReverb,
  airConditioner,
  backgroundNoise,
  chairScrape,
  cough,
  dbToAmp,
  dentalDrill,
  doorSlam,
  gaussian,
  makeReference,
  meanSquare,
  mixInto,
  mulberry32,
  nearbyTalker,
  powDb,
  roomEcho,
  scaleInPlace,
  wallTransmit,
} from "./synth.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND = path.resolve(HERE, "..", "..");
const VOICE_SRC = path.join(FRONTEND, "src", "audio", "voice");
const BUILD_DIR = path.join(FRONTEND, "node_modules", ".cache", "voice_ai_benchmark");
const MODEL_PATH = path.join(FRONTEND, "public", "ml", "silero_vad_v5.onnx");
/** Versioned ORT runtime (npm run sync:ml) — the same file the browser loads from /ml/ort/1.31.1/. */
const ORT_VERSION = "1.31.1";
const WASM_PATH = path.join(FRONTEND, "public", "ml", "ort", ORT_VERSION, "ort-wasm-simd-threaded.wasm");
const SPEECH_MP3 = path.join(FRONTEND, "public", "audio", "demo", "counseling_speech.mp3");

const FRAME = 512;
const FRAME_SEC = FRAME / SR;

const args = process.argv.slice(2);
const argVal = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const ONLY = argVal("--only") ? new Set(argVal("--only").split(",")) : null;
const JSON_OUT = argVal("--json");

// ---------------------------------------------------------------------------
// 1. Transpile the real TypeScript pipeline to ESM
// ---------------------------------------------------------------------------

function buildPipeline() {
  const require = createRequire(path.join(FRONTEND, "package.json"));
  const ts = require("typescript");
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  for (const name of ["types", "echoSuppressor", "sileroVadDetector", "boostController", "voice-ai.worker"]) {
    const src = fs.readFileSync(path.join(VOICE_SRC, `${name}.ts`), "utf8");
    const out = ts.transpileModule(src, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        isolatedModules: true,
        verbatimModuleSyntax: false,
      },
      fileName: `${name}.ts`,
    });
    // Relative specifiers ("./types") → explicit ESM files ("./types.mjs").
    const code = out.outputText.replace(/(from\s+|import\s*\(\s*)(["'])(\.\/[^"']+)\2/g, (_m, pre, q, spec) =>
      `${pre}${q}${spec}.mjs${q}`
    );
    fs.writeFileSync(path.join(BUILD_DIR, `${name}.mjs`), code);
  }
  return path.join(BUILD_DIR, "voice-ai.worker.mjs");
}

// ---------------------------------------------------------------------------
// 2. Decode counseling_speech.mp3 → 16 kHz mono float32 (python3 + PyAV)
// ---------------------------------------------------------------------------

const DECODE_PY = `
import sys, av
c = av.open(sys.argv[1])
rs = av.AudioResampler(format="flt", layout="mono", rate=16000)
out = sys.stdout.buffer
def emit(frames):
    for f in frames:
        out.write(bytes(f.planes[0])[: f.samples * 4])
for fr in c.decode(audio=0):
    emit(rs.resample(fr))
emit(rs.resample(None))
`;

function decodeSpeech() {
  const res = spawnSync("python3", ["-I", "-c", DECODE_PY, SPEECH_MP3], { maxBuffer: 256 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(`python3/av decode failed: ${res.stderr?.toString()}`);
  const buf = res.stdout;
  const f = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + (buf.length - (buf.length % 4))));
  return Float32Array.from(f);
}

// ---------------------------------------------------------------------------
// 3. Pipeline runner
// ---------------------------------------------------------------------------

let mod = null;
let SileroVadDetector = null;
const modelBytes = fs.readFileSync(MODEL_PATH);
const wasmBinary = fs.readFileSync(WASM_PATH);
const inferTimes = [];
const procTimes = [];

async function loadModules(entry) {
  mod = await import(pathToFileURL(entry).href);
  ({ SileroVadDetector } = await import(pathToFileURL(path.join(BUILD_DIR, "sileroVadDetector.mjs")).href));
}

/**
 * Feed (mic, ref) through a fresh VoiceAiPipeline.
 * hooks.beforeFrame(i, pipeline) runs before frame i (e.g. notifyVolumeChange).
 * hooks.pipeline: VoiceAiPipelineOptions (delay hint, degraded mode, boost cap).
 * hooks.rt60: Room-Calibration RT60 (s) applied right after construction, like the Worker's INIT.
 * hooks.loop: CLOSED LOOP — `mic`/`ref` are then the 0 dB-boost base signals: { echo, rest,
 *   delayMs, gainPerDb }. Every frame the speaker output (ref) is scaled by the controller's
 *   current boost and the acoustic echo of each sample by the boost that was playing when that
 *   sample left the speaker (delayMs earlier): boost → masker → room → mic → boost.
 */
async function runPipeline(mic, ref, hooks = {}) {
  const detector = new SileroVadDetector();
  await detector.init({ modelUrl: "/ml/silero_vad_v5.onnx", modelBytes, wasmBinary });
  const pipe = new mod.VoiceAiPipeline(detector, hooks.pipeline);
  if (hooks.rt60 !== undefined) pipe.setRt60(hooks.rt60);
  const loop = hooks.loop;
  const nFrames = Math.floor(Math.min(mic.length, ref.length) / FRAME);
  const frameGain = loop ? new Float32Array(nFrames) : null;
  const loopDelay = loop ? Math.round((loop.delayMs / 1000) * SR) : 0;
  let lastBoost = 0;
  const tr = {
    n: nFrames,
    boost: new Float32Array(nFrames),
    prob: new Float32Array(nFrames),
    excess: new Float32Array(nFrames),
    delayMs: new Float32Array(nFrames),
    calibrating: new Uint8Array(nFrames),
    active: new Uint8Array(nFrames), // SPEAKING | HANGOVER
    inferred: new Uint8Array(nFrames),
    coh: new Float32Array(nFrames),
    erle: new Float32Array(nFrames),
  };
  const m = new Float32Array(FRAME);
  const r = new Float32Array(FRAME);
  for (let i = 0; i < nFrames; i++) {
    hooks.beforeFrame?.(i, pipe);
    if (loop) {
      const g = Math.pow(10, (lastBoost * (loop.gainPerDb ?? 1)) / 20);
      frameGain[i] = g;
      for (let n = 0; n < FRAME; n++) {
        const t = i * FRAME + n;
        const src = Math.floor((t - loopDelay) / FRAME);
        const ge = src >= 0 ? frameGain[src] : 1;
        r[n] = ref[t] * g;
        m[n] = loop.echo[t] * ge + loop.rest[t];
      }
    } else {
      m.set(mic.subarray(i * FRAME, (i + 1) * FRAME));
      r.set(ref.subarray(i * FRAME, (i + 1) * FRAME));
    }
    const res = await pipe.processFrame(m, r);
    lastBoost = res.boostDb;
    tr.boost[i] = res.boostDb;
    tr.prob[i] = res.speechProb;
    tr.excess[i] = res.excessDb;
    tr.delayMs[i] = res.delayMs;
    tr.calibrating[i] = res.calibrating ? 1 : 0;
    tr.active[i] = res.state !== "IDLE" ? 1 : 0;
    tr.inferred[i] = res.inferred ? 1 : 0;
    tr.coh[i] = res.echoCoherence;
    tr.erle[i] = res.erleDb;
    if (res.inferred) inferTimes.push(res.inferMs);
    procTimes.push(res.procMs);
  }
  if (pipe.consecutiveInferErrors > 0) throw new Error("inference errors during run");
  tr.nlmsTaps = pipe.echo.nlmsTaps;
  tr.driftPpm = pipe.echo.clockDriftPpm ?? 0;
  await pipe.dispose();
  return tr;
}

// ---------------------------------------------------------------------------
// 4. Scene helpers
// ---------------------------------------------------------------------------

const MASKER_DB = -22; // reference RMS (dBFS)
const ECHO_GAIN_DB = -10; // speaker → mic room attenuation
const BG_DB = -64;

/**
 * Reverberant waiting-room echo (T11): direct path at `delayMs` + early reflections + a Gaussian
 * diffuse tail with an RT60 exponential envelope (−60 dB / rt60), cosine-faded to zero at
 * `tailMs`. The diffuse energy is `wetDb` relative to direct + early (beyond the critical
 * distance), so a large share of the echo lies beyond the default 32 ms NLMS span. The total echo
 * is normalized to ECHO_GAIN_DB below the reference, like roomEcho().
 */
function longReverbEcho(ref, { delayMs, rt60, tailMs = 96, wetDb = 0, seed }) {
  const rand = mulberry32(seed);
  const len = Math.round((tailMs / 1000) * SR);
  const h = new Float64Array(len);
  h[0] = 1;
  [3.1, 7.4, 11.9, 17.3, 23.8].forEach((ms, k) => {
    h[Math.round((ms / 1000) * SR)] += [0.45, 0.35, 0.3, 0.22, 0.18][k] * (rand() < 0.5 ? -1 : 1);
  });
  let dryE = 0;
  for (let i = 0; i < len; i++) dryE += h[i] * h[i];
  const d = new Float64Array(len);
  const start = Math.round(0.002 * SR);
  const fade = Math.round(0.008 * SR);
  let wetE = 0;
  for (let i = start; i < len; i++) {
    const t = i / SR;
    const env = Math.pow(10, (-3 * t) / rt60); // amplitude: −60 dB at t = rt60
    const f = i >= len - fade ? 0.5 + 0.5 * Math.cos((Math.PI * (i - (len - fade))) / fade) : 1;
    d[i] = gaussian(rand) * env * f;
    wetE += d[i] * d[i];
  }
  const wg = Math.sqrt((dryE * Math.pow(10, wetDb / 10)) / wetE);
  for (let i = 0; i < len; i++) h[i] += wg * d[i];
  const n = ref.length;
  const dly = Math.round((delayMs / 1000) * SR);
  const echo = new Float32Array(n);
  for (let i = dly; i < n; i++) {
    const base = i - dly;
    const jMax = Math.min(len - 1, base);
    let s = 0;
    for (let j = 0; j <= jMax; j++) s += h[j] * ref[base - j];
    echo[i] = s;
  }
  return scaleInPlace(echo, Math.sqrt(meanSquare(ref) / Math.max(meanSquare(echo), 1e-20)) * dbToAmp(ECHO_GAIN_DB));
}

/**
 * Render/capture clock drift (T12): resamples the captured echo so its delay grows linearly by
 * `ppm` (+50 ppm → +0.8 samples/s, +3 ms after 60 s), linear fractional-sample interpolation.
 */
function clockDrift(x, ppm) {
  const eps = ppm * 1e-6;
  const n = x.length;
  const y = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const pos = i - eps * i;
    const i0 = Math.floor(pos);
    const fr = pos - i0;
    if (i0 >= 0 && i0 + 1 < n) y[i] = x[i0] * (1 - fr) + x[i0 + 1] * fr;
  }
  return y;
}

function selfOutput(mode, seconds, seed, { delayMs, jitterMs = 0, refGain = null, longRt60 = null, driftPpm = 0 }) {
  const ref = makeReference(mode, seconds, seed, MASKER_DB);
  if (refGain) for (let i = 0; i < ref.length; i++) ref[i] *= refGain(i);
  let echo =
    longRt60 !== null
      ? longReverbEcho(ref, { delayMs, rt60: longRt60, seed: seed + 11 })
      : roomEcho(ref, { delayMs, jitterMs, gainDb: ECHO_GAIN_DB, seed: seed + 11 });
  if (driftPpm) echo = clockDrift(echo, driftPpm);
  const mic = Float32Array.from(echo);
  mixInto(mic, backgroundNoise(mic.length, seed + 23, BG_DB));
  return { ref, echo, mic };
}

/** Frame-level ground truth: frames where the talker's own signal is active. */
function speechFrames(talker, nFrames) {
  const db = new Float32Array(nFrames);
  for (let i = 0; i < nFrames; i++) db[i] = powDb(meanSquare(talker, i * FRAME, Math.min(talker.length, (i + 1) * FRAME)));
  const sorted = Array.from(db).filter((v) => v > -100).sort((a, b) => a - b);
  const ref = sorted[Math.floor(sorted.length * 0.95)];
  const mask = new Uint8Array(nFrames);
  for (let i = 0; i < nFrames; i++) mask[i] = db[i] > ref - 25 ? 1 : 0;
  return mask;
}

/** RMS over the active-speech samples only (so SNR is not diluted by pauses). */
function activeMs(talker) {
  const n = Math.floor(talker.length / FRAME);
  const mask = speechFrames(talker, n);
  let s = 0;
  let c = 0;
  for (let i = 0; i < n; i++) {
    if (!mask[i]) continue;
    s += meanSquare(talker, i * FRAME, (i + 1) * FRAME);
    c++;
  }
  return c ? s / c : 0;
}

const maxOf = (a, from = 0, to = a.length) => {
  let m = -Infinity;
  for (let i = from; i < to; i++) if (a[i] > m) m = a[i];
  return m;
};
const meanOf = (a, from = 0, to = a.length) => {
  let s = 0;
  for (let i = from; i < to; i++) s += a[i];
  return to > from ? s / (to - from) : 0;
};
const firstNonCal = (tr) => {
  let i = 0;
  while (i < tr.n && tr.calibrating[i]) i++;
  return i;
};
/** Human-readable list of SPEAKING/HANGOVER segments (diagnostics for false activations). */
function activeSegments(tr, limit = 6) {
  const segs = [];
  let i = 0;
  while (i < tr.n && segs.length < limit) {
    if (!tr.active[i]) {
      i++;
      continue;
    }
    const a = i;
    while (i < tr.n && tr.active[i]) i++;
    const lo = Math.max(0, a - 8);
    segs.push(
      `${(a * FRAME_SEC).toFixed(2)}–${(i * FRAME_SEC).toFixed(2)}s (p≤${maxOf(tr.prob, lo, i).toFixed(2)}, ` +
        `ex≤${maxOf(tr.excess, lo, i).toFixed(1)}dB, boost≤${maxOf(tr.boost, a, Math.min(tr.n, i + 100)).toFixed(2)})`
    );
  }
  return segs.length ? ` active: ${segs.join(", ")}` : "";
}
const pct = (x) => `${(100 * x).toFixed(1)}%`;
const f2 = (x) => x.toFixed(2);

// ---------------------------------------------------------------------------
// 5. Scenarios
// ---------------------------------------------------------------------------

const results = [];
function record(id, name, pass, metrics, detail) {
  results.push({ id, name, pass, metrics, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${id}  ${name}  —  ${metrics}${detail ? `\n        ${detail}` : ""}`);
}

async function T1() {
  const parts = [];
  let worst = 0;
  for (const [k, mode] of ["cloud", "canyon", "deep_sea", "blue_sky"].entries()) {
    const { ref, mic } = selfOutput(mode, 60, 100 + k, { delayMs: 20 });
    const tr = await runPipeline(mic, ref);
    const mx = maxOf(tr.boost);
    const act = tr.active.reduce((a, b) => a + b, 0);
    worst = Math.max(worst, mx);
    parts.push(
      `${mode}: max ${f2(mx)} dB, active ${act}f, delay ${f2(tr.delayMs[tr.n - 1])} ms, ERLE ${f2(tr.erle[tr.n - 1])} dB, ` +
        `γ² ${f2(meanOf(tr.coh, firstNonCal(tr)))}${activeSegments(tr)}`
    );
  }
  record("T1", "self-runaway, wired 20 ms, 4 modes × 60 s", worst <= 0.2, `max boostDb ${worst.toFixed(3)} dB (≤ 0.2)`, parts.join(" | "));
}

async function T2() {
  const parts = [];
  let worstBoost = 0;
  let worstErr = 0;
  for (const [k, mode] of ["cloud", "canyon"].entries()) {
    const { ref, mic } = selfOutput(mode, 60, 200 + k, { delayMs: 180, jitterMs: 3 });
    const tr = await runPipeline(mic, ref);
    const s = firstNonCal(tr);
    let err = 0;
    for (let i = s; i < tr.n; i++) err = Math.max(err, Math.abs(tr.delayMs[i] - 180));
    const mx = maxOf(tr.boost);
    worstBoost = Math.max(worstBoost, mx);
    worstErr = Math.max(worstErr, err);
    parts.push(`${mode}: max ${f2(mx)} dB, max |delay−180| ${f2(err)} ms (final ${f2(tr.delayMs[tr.n - 1])} ms)${activeSegments(tr)}`);
  }
  record(
    "T2",
    "self-runaway, Bluetooth 180 ms ±3 ms, 2 modes × 60 s",
    worstBoost <= 0.3 && worstErr <= 5,
    `delay err ${f2(worstErr)} ms (≤ 5), max boostDb ${worstBoost.toFixed(3)} dB (≤ 0.3)`,
    parts.join(" | ")
  );
}

/** Speech-in-self-output scene shared by T3/T4/T8/T10. */
async function speechScene(speech, talkerFx, snrDb, mode, seed, echoOpts, hooks = {}) {
  const lead = 6; // s of masker-only before the dialogue (calibration + floor)
  const tail = 4;
  const seconds = lead + speech.length / SR + tail;
  const { ref, echo, mic } = selfOutput(mode, seconds, seed, echoOpts);
  const talker = talkerFx(speech);
  const placed = new Float32Array(mic.length);
  mixInto(placed, talker, Math.round(lead * SR));
  const gain = Math.sqrt((meanSquare(echo) * Math.pow(10, snrDb / 10)) / activeMs(talker));
  for (let i = 0; i < placed.length; i++) placed[i] *= gain;
  mixInto(mic, placed);
  const tr = await runPipeline(mic, ref, hooks);
  const truth = speechFrames(placed, tr.n);
  let tp = 0;
  let pos = 0;
  let fp = 0;
  let neg = 0;
  let vadHit = 0;
  let cohS = 0;
  let cohN = 0;
  const s = firstNonCal(tr);
  for (let i = s; i < tr.n; i++) {
    if (truth[i]) {
      pos++;
      tp += tr.active[i];
      vadHit += tr.prob[i] >= 0.42 ? 1 : 0;
      cohS += tr.coh[i];
    } else {
      neg++;
      fp += tr.active[i];
      cohN += tr.coh[i];
    }
  }
  return {
    tr,
    tpr: tp / pos,
    vadTpr: vadHit / pos,
    peak: maxOf(tr.boost),
    pos,
    fpNonSpeech: fp / Math.max(1, neg),
    cohSpeech: cohS / Math.max(1, pos),
    cohNoSpeech: cohN / Math.max(1, neg),
    erle: tr.erle[tr.n - 1],
  };
}

async function T3(speech) {
  const parts = [];
  let minTpr = 1;
  let minPeak = Infinity;
  const variants = [
    ["cloud", { delayMs: 20 }, "wired"],
    ["canyon", { delayMs: 180, jitterMs: 3 }, "BT"],
  ];
  for (const [k, [mode, eo, label]] of variants.entries()) {
    const r = await speechScene(speech, wallTransmit, 3, mode, 300 + k, eo);
    minTpr = Math.min(minTpr, r.tpr);
    minPeak = Math.min(minPeak, r.peak);
    parts.push(`${label}/${mode}: TPR ${pct(r.tpr)} (raw VAD ${pct(r.vadTpr)}, ${r.pos} speech frames), peak ${f2(r.peak)} dB, γ² speech/none ${f2(r.cohSpeech)}/${f2(r.cohNoSpeech)}, ERLE ${f2(r.erle)} dB`);
  }
  record(
    "T3",
    "wall-attenuated dialogue (1.8 kHz LPF + reverb), SNR +3 dB",
    minTpr >= 0.9 && minPeak >= 2.0,
    `TPR ${pct(minTpr)} (≥ 90%), peak boostDb ${f2(minPeak)} dB (≥ 2.0)`,
    parts.join(" | ")
  );
}

async function T4(speech) {
  const parts = [];
  let minTpr = 1;
  let minPeak = Infinity;
  const variants = [
    ["blue_sky", { delayMs: 20 }, "wired"],
    ["cloud", { delayMs: 180, jitterMs: 3 }, "BT"],
  ];
  for (const [k, [mode, eo, label]] of variants.entries()) {
    const r = await speechScene(speech, nearbyTalker, 6, mode, 400 + k, eo);
    minTpr = Math.min(minTpr, r.tpr);
    minPeak = Math.min(minPeak, r.peak);
    parts.push(`${label}/${mode}: TPR ${pct(r.tpr)} (raw VAD ${pct(r.vadTpr)}, ${r.pos} speech frames), peak ${f2(r.peak)} dB, γ² speech/none ${f2(r.cohSpeech)}/${f2(r.cohNoSpeech)}, ERLE ${f2(r.erle)} dB`);
  }
  record(
    "T4",
    "nearby waiting-room dialogue (full band), SNR +6 dB",
    minTpr >= 0.95 && minPeak >= 3.5,
    `TPR ${pct(minTpr)} (≥ 95%), peak boostDb ${f2(minPeak)} dB (≥ 3.5)`,
    parts.join(" | ")
  );
}

async function T5() {
  const seconds = 60;
  const parts = [];
  let worstFpr = 0;
  let worstBoost = 0;
  const variants = [
    ["cloud", { delayMs: 20 }, "wired"],
    ["canyon", { delayMs: 180, jitterMs: 3 }, "BT"],
  ];
  for (const [k, [mode, eo, label]] of variants.entries()) {
    const seed = 500 + k;
    const { ref, echo, mic } = selfOutput(mode, seconds, seed, eo);
    const echoRms = Math.sqrt(meanSquare(echo));
    // Each event's RMS relative to the self-echo RMS (loud on purpose: big excessDb).
    const events = [
      { at: 5.0, clip: doorSlam(seed + 1), db: 12, name: "door" },
      { at: 9.0, clip: chairScrape(seed + 2), db: 6, name: "chair" },
      { at: 13.0, clip: airConditioner(12, seed + 3), db: 3, name: "AC" },
      { at: 28.0, clip: dentalDrill(8, seed + 4), db: 6, name: "drill" },
      { at: 39.0, clip: cough(seed + 5), db: 10, name: "cough" },
      { at: 43.0, clip: doorSlam(seed + 6), db: 15, name: "door2" },
      { at: 47.0, clip: chairScrape(seed + 7), db: 9, name: "chair2" },
      { at: 52.0, clip: cough(seed + 8), db: 14, name: "cough2" },
    ];
    for (const e of events) mixInto(mic, e.clip, Math.round(e.at * SR), echoRms * dbToAmp(e.db));
    const tr = await runPipeline(mic, ref);
    const s = firstNonCal(tr);
    let fp = 0;
    for (let i = s; i < tr.n; i++) fp += tr.active[i];
    const fpr = fp / (tr.n - s);
    const mx = maxOf(tr.boost);
    worstFpr = Math.max(worstFpr, fpr);
    worstBoost = Math.max(worstBoost, mx);
    const perEvent = events
      .map((e) => {
        const a = Math.floor(e.at / FRAME_SEC);
        const b = Math.min(tr.n, Math.ceil((e.at + e.clip.length / SR + 1.6) / FRAME_SEC));
        let act = 0;
        for (let i = a; i < b; i++) act += tr.active[i];
        return `${e.name}:${act}f/p${f2(maxOf(tr.prob, a, b))}`;
      })
      .join(" ");
    parts.push(`${label}/${mode}: FPR ${pct(fpr)}, max ${f2(mx)} dB [${perEvent}]`);
  }
  record(
    "T5",
    "non-speech distractors (door, chair, AC, drill, cough) + self-output",
    worstFpr < 0.05 && worstBoost < 0.5,
    `frame FPR ${pct(worstFpr)} (< 5%), max false boostDb ${worstBoost.toFixed(3)} dB (< 0.5)`,
    parts.join(" | ")
  );
}

async function T6() {
  const seconds = 40;
  const stepAt = 20; // s
  const stepDb = 6; // 50 % → 85 % masterVolume, rounded up to +6 dB
  const parts = [];
  let worstSpike = 0;
  let worstSettle = 0;
  const variants = [
    ["cloud", { delayMs: 20 }, "wired"],
    ["canyon", { delayMs: 180, jitterMs: 3 }, "BT"],
  ];
  for (const [k, [mode, eo, label]] of variants.entries()) {
    const stepSample = Math.round(stepAt * SR);
    // The reference tap is post-masterVolume: ref and (therefore) the acoustic echo both step.
    const g = dbToAmp(stepDb - 3); // base level −3 dB, then +6 dB after the step
    const g0 = dbToAmp(-3);
    const { ref, mic } = selfOutput(mode, seconds, 600 + k, { ...eo, refGain: (i) => (i >= stepSample ? g : g0) });
    const stepFrame = Math.floor(stepSample / FRAME);
    const tr = await runPipeline(mic, ref, {
      beforeFrame: (i, pipe) => {
        if (i === stepFrame) pipe.notifyVolumeChange();
      },
    });
    const spike = maxOf(tr.boost, stepFrame);
    const settleFrom = stepFrame + Math.ceil(3 / FRAME_SEC);
    const settle = maxOf(tr.boost, settleFrom);
    const pre = maxOf(tr.boost, 0, stepFrame);
    worstSpike = Math.max(worstSpike, spike, pre);
    worstSettle = Math.max(worstSettle, settle);
    parts.push(`${label}/${mode}: pre-step max ${f2(pre)} dB, post-step spike ${spike.toFixed(3)} dB, max after +3 s ${settle.toFixed(3)} dB`);
  }
  record(
    "T6",
    "masterVolume step +6 dB (50%→85%) during silence",
    worstSpike <= 0.5 && worstSettle <= 0.1,
    `spike ${worstSpike.toFixed(3)} dB (≤ 0.5), after 3 s ${worstSettle.toFixed(3)} dB (≤ 0.1)`,
    parts.join(" | ")
  );
}


// ---------------------------------------------------------------------------
// T7 — closed loop (boost → masker → room → mic)
// ---------------------------------------------------------------------------

/**
 * Base (0 dB boost) closed-loop scene. `pathChangeAt` (s) swaps the acoustic echo path mid-run
 * (speaker moved: +6 dB coupling, +6 ms delay, different reflections) WITHOUT any notification.
 */
function loopScene(mode, seconds, seed, { delayMs, jitterMs = 0, pathChangeAt = null }) {
  const ref = makeReference(mode, seconds, seed, MASKER_DB);
  const echo = roomEcho(ref, { delayMs, jitterMs, gainDb: ECHO_GAIN_DB, seed: seed + 11 });
  if (pathChangeAt !== null) {
    const echoB = roomEcho(ref, { delayMs: delayMs + 6, jitterMs, gainDb: ECHO_GAIN_DB + 6, wetDb: -6, seed: seed + 97 });
    const at = Math.round(pathChangeAt * SR);
    const xf = Math.round(0.05 * SR);
    for (let i = at; i < echo.length; i++) {
      const w = Math.min(1, (i - at) / xf);
      echo[i] = (1 - w) * echo[i] + w * echoB[i];
    }
  }
  const rest = backgroundNoise(ref.length, seed + 23, BG_DB);
  return { ref, echo, rest };
}

async function T7(speech) {
  const parts = [];
  let worstSilent = 0;
  let pass = true;
  // (a) No talker: the boost must never start feeding on its own output.
  const silentVariants = [
    ["cloud", { delayMs: 20 }, "wired", 0.2],
    ["blue_sky", { delayMs: 20 }, "wired", 0.2],
    ["canyon", { delayMs: 180, jitterMs: 3 }, "BT180", 0.3],
    ["cloud", { delayMs: 420, jitterMs: 3 }, "BT420", 0.3],
    ["deep_sea", { delayMs: 20, pathChangeAt: 25 }, "wired+path-change", 0.3],
    ["canyon", { delayMs: 180, jitterMs: 3, pathChangeAt: 25 }, "BT180+path-change", 0.3],
  ];
  for (const [k, [mode, eo, label, limit]] of silentVariants.entries()) {
    const sc = loopScene(mode, 60, 700 + k, eo);
    const tr = await runPipeline(sc.echo, sc.ref, { loop: { echo: sc.echo, rest: sc.rest, delayMs: eo.delayMs } });
    const mx = maxOf(tr.boost);
    const act = tr.active.reduce((a, b) => a + b, 0);
    worstSilent = Math.max(worstSilent, mx);
    if (mx > limit) pass = false;
    parts.push(`${label}/${mode}: max ${f2(mx)} dB (≤ ${limit}), active ${act}f, ERLE ${f2(tr.erle[tr.n - 1])} dB${activeSegments(tr, 3)}`);
  }

  // (b) Real speech pushes the boost up; after the talker stops the loop must release to ~0 and
  //     never re-trigger on its own (now louder) output.
  let worstTail = 0;
  let worstRetrig = 0;
  let minPeak = Infinity;
  const speechVariants = [
    ["cloud", { delayMs: 20 }, "wired"],
    ["canyon", { delayMs: 180, jitterMs: 3 }, "BT180"],
  ];
  for (const [k, [mode, eo, label]] of speechVariants.entries()) {
    const lead = 6;
    const tail = 30;
    const seconds = lead + speech.length / SR + tail;
    const sc = loopScene(mode, seconds, 720 + k, eo);
    const talker = nearbyTalker(speech);
    const placed = new Float32Array(sc.ref.length);
    mixInto(placed, talker, Math.round(lead * SR));
    const gain = Math.sqrt((meanSquare(sc.echo) * Math.pow(10, 6 / 10)) / activeMs(talker));
    for (let i = 0; i < placed.length; i++) sc.rest[i] += placed[i] * gain;
    const tr = await runPipeline(sc.echo, sc.ref, { loop: { echo: sc.echo, rest: sc.rest, delayMs: eo.delayMs } });
    const truth = speechFrames(placed, tr.n);
    let end = 0;
    for (let i = 0; i < tr.n; i++) if (truth[i]) end = i;
    const peak = maxOf(tr.boost);
    const retrigFrom = end + Math.ceil(3 / FRAME_SEC);
    let retrig = 0;
    for (let i = retrigFrom; i < tr.n; i++) retrig += tr.active[i];
    const tailBoost = maxOf(tr.boost, Math.min(tr.n - 1, end + Math.ceil(25 / FRAME_SEC)));
    minPeak = Math.min(minPeak, peak);
    worstTail = Math.max(worstTail, tailBoost);
    worstRetrig = Math.max(worstRetrig, retrig);
    parts.push(
      `${label}/${mode} speech: peak ${f2(peak)} dB, boost at end+25 s ${f2(tailBoost)} dB, active frames after end+3 s ${retrig}`
    );
  }
  pass = pass && minPeak >= 3.5 && worstTail <= 0.5 && worstRetrig === 0;
  record(
    "T7",
    "CLOSED LOOP boost→masker→room→mic (silence, speech→silence, echo-path change)",
    pass,
    `silent max ${worstSilent.toFixed(3)} dB (wired ≤ 0.2 / BT ≤ 0.3), speech peak ${f2(minPeak)} dB (≥ 3.5), ` +
      `end+25 s ${worstTail.toFixed(3)} dB (≤ 0.5), re-triggers ${worstRetrig} (= 0)`,
    parts.join(" | ")
  );
}

// ---------------------------------------------------------------------------
// T8 — 420 ms Bluetooth delay
// ---------------------------------------------------------------------------

async function T8(speech) {
  const parts = [];
  let worstBoost = 0;
  let worstErr = 0;
  for (const [k, mode] of ["cloud", "canyon"].entries()) {
    const { ref, mic } = selfOutput(mode, 60, 800 + k, { delayMs: 420, jitterMs: 3 });
    const tr = await runPipeline(mic, ref);
    const s = firstNonCal(tr);
    let err = 0;
    for (let i = s; i < tr.n; i++) err = Math.max(err, Math.abs(tr.delayMs[i] - 420));
    const mx = maxOf(tr.boost);
    worstBoost = Math.max(worstBoost, mx);
    worstErr = Math.max(worstErr, err);
    parts.push(`${mode}: max ${f2(mx)} dB, max |delay−420| ${f2(err)} ms (final ${f2(tr.delayMs[tr.n - 1])} ms)${activeSegments(tr, 3)}`);
  }
  // Room-Calibration hint of 420 ms (accepted now that hints go up to 500 ms) → early calibration.
  const { ref, mic } = selfOutput("deep_sea", 20, 810, { delayMs: 420, jitterMs: 3 });
  const trH = await runPipeline(mic, ref, { pipeline: { echo: { initialDelayMs: 420 } } });
  const calEnd = firstNonCal(trH) * FRAME_SEC;
  let errH = 0;
  for (let i = firstNonCal(trH); i < trH.n; i++) errH = Math.max(errH, Math.abs(trH.delayMs[i] - 420));
  worstErr = Math.max(worstErr, errH);
  worstBoost = Math.max(worstBoost, maxOf(trH.boost));
  parts.push(`hint 420 ms: calibration done at ${f2(calEnd)} s (≤ 1.2), max |delay−420| ${f2(errH)} ms`);
  // Detection still works behind a 420 ms echo path.
  const r = await speechScene(speech, nearbyTalker, 6, "cloud", 820, { delayMs: 420, jitterMs: 3 });
  parts.push(`speech @420 ms: TPR ${pct(r.tpr)} (raw VAD ${pct(r.vadTpr)}), peak ${f2(r.peak)} dB`);
  record(
    "T8",
    "Bluetooth 420 ms ±3 ms (0–500 ms GCC-PHAT): self-runaway, hint, detection",
    worstErr <= 5 && worstBoost <= 0.3 && calEnd <= 1.2 && r.tpr >= 0.95 && r.peak >= 3.5,
    `delay err ${f2(worstErr)} ms (≤ 5), max boostDb ${worstBoost.toFixed(3)} dB (≤ 0.3), hinted cal ${f2(calEnd)} s, ` +
      `speech TPR ${pct(r.tpr)} (≥ 95%), peak ${f2(r.peak)} dB (≥ 3.5)`,
    parts.join(" | ")
  );
}

// ---------------------------------------------------------------------------
// T9 — BoostController units (no audio)
// ---------------------------------------------------------------------------

async function T9() {
  const { BoostController } = await import(pathToFileURL(path.join(BUILD_DIR, "boostController.mjs")).href);
  const dt = FRAME_SEC;
  const drive = (bc, frames, inp) => {
    let mx = 0;
    for (let i = 0; i < frames; i++) {
      const o = bc.update({ lowMidRatio: 3, calibrating: false, settling: false, dtSec: dt, ...inp });
      mx = Math.max(mx, o.boostDb);
    }
    return mx;
  };
  const sec = (x) => Math.round(x / dt);
  const parts = [];

  // (a) A single minimal false onset, then silence: HANGOVER has no floor → stays ≤ 0.2 dB.
  const a = new BoostController();
  let mxA = drive(a, 6, { speechProb: 0.45, excessDb: 2.2, echoCoherence: 0.2 });
  mxA = Math.max(mxA, drive(a, sec(4), { speechProb: 0.1, excessDb: 0, echoCoherence: 0.2 }));
  parts.push(`single false onset → max ${mxA.toFixed(3)} dB`);

  // (b) Echo-dominant "speech" (γ² 0.8) never onsets.
  const b = new BoostController();
  const mxB = drive(b, sec(20), { speechProb: 0.9, excessDb: 12, echoCoherence: 0.8 });
  parts.push(`echo-coherent p=0.9 → max ${mxB.toFixed(3)} dB`);

  // (c) boostCap 2.0 ("ai-degraded").
  const c = new BoostController({ boostCapDb: 2.0 });
  const mxC = drive(c, sec(30), { speechProb: 0.95, excessDb: 15, echoCoherence: 0.2 });
  parts.push(`cap 2.0 → max ${mxC.toFixed(3)} dB`);

  // (d) Stuck safety: onset with real evidence, then ≥ 5 dB held by echo-like evidence only.
  const d = new BoostController();
  drive(d, sec(3), { speechProb: 0.9, excessDb: 14, echoCoherence: 0.2 });
  drive(d, sec(185), { speechProb: 0.9, excessDb: 14, echoCoherence: 0.8 });
  const afterReset = drive(d, sec(10), { speechProb: 0.9, excessDb: 14, echoCoherence: 0.8 });
  const endD = d.boostDb;
  parts.push(`stuck echo-loop → resets ${d.stuckResetCount}, boost 10 s after ${endD.toFixed(2)} dB (max ${afterReset.toFixed(2)})`);

  // (e) Genuine long conversation (low γ²) is never reset.
  const e = new BoostController();
  const mxE = drive(e, sec(200), { speechProb: 0.9, excessDb: 14, echoCoherence: 0.2 });
  parts.push(`genuine 200 s speech → resets ${e.stuckResetCount}, boost ${e.boostDb.toFixed(2)} dB`);

  record(
    "T9",
    "BoostController: hangover floor 0, coherence gate, boostCap, stuck-boost reset",
    mxA <= 0.2 && mxB === 0 && mxC <= 2.0 + 1e-9 && mxC >= 1.5 && d.stuckResetCount === 1 && endD < 1.0 &&
      e.stuckResetCount === 0 && mxE >= 5.5,
    parts.join(", ")
  );
}

// ---------------------------------------------------------------------------
// T10 — "ai-degraded" (OS-forced AEC/AGC): NLMS bypass + 2 dB cap
// ---------------------------------------------------------------------------

async function T10(speech) {
  const deg = { pipeline: { degraded: true, boostCapDb: 2.0 } };
  const { ref, mic } = selfOutput("cloud", 60, 900, { delayMs: 20 });
  const tr = await runPipeline(mic, ref, deg);
  const mxSilent = maxOf(tr.boost);
  const r = await speechScene(speech, nearbyTalker, 6, "blue_sky", 901, { delayMs: 20 }, deg);
  record(
    "T10",
    "ai-degraded: NLMS bypass + boostCap 2 dB",
    mxSilent <= 0.2 && r.peak <= 2.0 + 1e-9 && r.peak >= 1.0,
    `silent max ${mxSilent.toFixed(3)} dB (≤ 0.2), speech peak ${f2(r.peak)} dB (1.0–2.0), TPR ${pct(r.tpr)}`
  );
}

// ---------------------------------------------------------------------------
// T11 — reverberant waiting room (RT60 0.85 s): RT60-adaptive NLMS tail (V-H1)
// ---------------------------------------------------------------------------

async function T11(speech) {
  const RT60 = 0.85;
  const eo = { delayMs: 20, longRt60: RT60 };
  const parts = [];

  // (a) RT60 → tap mapping (pure EchoSuppressor, no detector).
  const { EchoSuppressor } = await import(pathToFileURL(path.join(BUILD_DIR, "echoSuppressor.mjs")).href);
  const es = new EchoSuppressor();
  const seq = [];
  seq.push(es.nlmsTaps); // default
  for (const v of [undefined, NaN, 0.6, undefined, 0.3, 0.75, 0.55, 0.549, RT60]) {
    es.setRt60(v);
    seq.push(es.nlmsTaps);
  }
  const expected = [4, 4, 4, 6, 6, 4, 8, 6, 4, 8];
  const mapOk = seq.every((t, i) => t === expected[i]);
  parts.push(`taps default/undef/NaN/0.6/undef/0.3/0.75/0.55/0.549/0.85 = ${seq.join("/")}${mapOk ? "" : ` (expected ${expected.join("/")})`}`);

  // (b) Silence in the reverberant room: default 4 taps vs setRt60(0.85) → 8 taps (64 ms).
  const seconds = 40;
  const { ref, mic } = selfOutput("cloud", seconds, 1100, eo);
  const tail10 = (tr) => meanOf(tr.erle, Math.max(0, tr.n - Math.ceil(10 / FRAME_SEC)));
  const tr4 = await runPipeline(mic, ref);
  const tr8 = await runPipeline(mic, ref, { rt60: RT60 });
  const erle4 = tail10(tr4);
  const erle8 = tail10(tr8);
  const mx4 = maxOf(tr4.boost);
  const mx8 = maxOf(tr8.boost);
  parts.push(
    `silent 4 taps (${tr4.nlmsTaps}): ERLE ${f2(erle4)} dB, max ${f2(mx4)} dB${activeSegments(tr4, 3)}`,
    `silent setRt60(${RT60}) → ${tr8.nlmsTaps} taps: ERLE ${f2(erle8)} dB, max ${f2(mx8)} dB${activeSegments(tr8, 3)}`
  );

  // (c) Nearby talker in the same reverberant room, SNR +6 dB, 8 taps.
  const talkerFx = (s) => addReverb(nearbyTalker(s), RT60, -8);
  const r = await speechScene(speech, talkerFx, 6, "blue_sky", 1101, eo, { rt60: RT60 });
  parts.push(
    `speech (${r.tr.nlmsTaps} taps): TPR ${pct(r.tpr)} (raw VAD ${pct(r.vadTpr)}, ${r.pos} speech frames), peak ${f2(r.peak)} dB, ` +
      `γ² speech/none ${f2(r.cohSpeech)}/${f2(r.cohNoSpeech)}, ERLE ${f2(r.erle)} dB`
  );

  record(
    "T11",
    `reverberant waiting room RT60 ${RT60} s (96 ms tail): RT60-adaptive NLMS 4 → 8 taps`,
    mapOk && tr8.nlmsTaps === 8 && r.tr.nlmsTaps === 8 && erle8 > erle4 && erle8 >= 6 && mx8 <= 0.2 &&
      r.tpr >= 0.9 && r.peak >= 2.0,
    `taps ${tr8.nlmsTaps} (= 8), ERLE ${f2(erle8)} dB vs ${f2(erle4)} dB @4 taps (> 4-tap, ≥ 6), silent max ${mx8.toFixed(3)} dB (≤ 0.2), ` +
      `speech TPR ${pct(r.tpr)} (≥ 90%), peak ${f2(r.peak)} dB (≥ 2.0)`,
    parts.join(" | ")
  );
}

// ---------------------------------------------------------------------------
// T12 — +50 ppm render/capture clock drift (V-H1 fractional drift tracking)
// ---------------------------------------------------------------------------

async function T12(speech) {
  const PPM = 50;
  const BASE_MS = 20;
  const eo = { delayMs: BASE_MS, driftPpm: PPM };
  /** True echo delay (ms) at the end of frame i. */
  const trueDelayMs = (i) => BASE_MS + PPM * 1e-3 * (((i + 1) * FRAME) / SR);
  const tail10 = (tr) => meanOf(tr.erle, Math.max(0, tr.n - Math.ceil(10 / FRAME_SEC)));
  const parts = [];

  // (a) 60 s of masker only while the echo delay ramps 20 → 23 ms.
  let worstBoost = 0;
  let worstErr = 0;
  let minErle = Infinity;
  for (const [k, mode] of ["cloud", "blue_sky"].entries()) {
    const { ref, mic } = selfOutput(mode, 60, 1200 + k, eo);
    const tr = await runPipeline(mic, ref);
    const mx = maxOf(tr.boost);
    const err = Math.abs(tr.delayMs[tr.n - 1] - trueDelayMs(tr.n - 1));
    const erle = tail10(tr);
    worstBoost = Math.max(worstBoost, mx);
    worstErr = Math.max(worstErr, err);
    minErle = Math.min(minErle, erle);
    parts.push(
      `${mode}: max ${f2(mx)} dB, final delay ${f2(tr.delayMs[tr.n - 1])} ms (true ${f2(trueDelayMs(tr.n - 1))}, ` +
        `err ${f2(err)}), drift est ${f2(tr.driftPpm)} ppm, ERLE(last 10 s) ${f2(erle)} dB${activeSegments(tr, 3)}`
    );
  }

  // (b) Nearby talker while the clock drifts, SNR +6 dB.
  const r = await speechScene(speech, nearbyTalker, 6, "canyon", 1210, eo);
  parts.push(
    `speech: TPR ${pct(r.tpr)} (raw VAD ${pct(r.vadTpr)}, ${r.pos} speech frames), peak ${f2(r.peak)} dB, ` +
      `drift est ${f2(r.tr.driftPpm)} ppm, ERLE ${f2(r.erle)} dB`
  );

  record(
    "T12",
    `+${PPM} ppm clock drift over 60 s (echo ${BASE_MS} → ${BASE_MS + 3} ms): fractional drift tracking`,
    worstBoost <= 0.2 && worstErr <= 3 && minErle >= 6 && r.tpr >= 0.9 && r.peak >= 2.0,
    `silent max ${worstBoost.toFixed(3)} dB (≤ 0.2), final delay err ${f2(worstErr)} ms (≤ 3), ERLE ${f2(minErle)} dB (≥ 6), ` +
      `speech TPR ${pct(r.tpr)} (≥ 90%), peak ${f2(r.peak)} dB (≥ 2.0)`,
    parts.join(" | ")
  );
}

// ---------------------------------------------------------------------------
// 6. Main
// ---------------------------------------------------------------------------

function percentile(a, q) {
  if (!a.length) return NaN;
  const s = Float64Array.from(a).sort();
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

async function main() {
  const t0 = Date.now();
  const entry = buildPipeline();
  if (args.includes("--build-only")) return;
  await loadModules(entry);
  const speech = decodeSpeech();
  console.log(
    `CloudMask voice-AI benchmark — real VoiceAiPipeline + Silero VAD v5 (onnxruntime-web WASM, 1 thread)\n` +
      `speech: counseling_speech.mp3 → ${(speech.length / SR).toFixed(2)} s @ 16 kHz mono\n`
  );
  const run = (id) => !ONLY || ONLY.has(id);
  if (run("T1")) await T1();
  if (run("T2")) await T2();
  if (run("T3")) await T3(speech);
  if (run("T4")) await T4(speech);
  if (run("T5")) await T5();
  if (run("T6")) await T6();
  if (run("T7")) await T7(speech);
  if (run("T8")) await T8(speech);
  if (run("T9")) await T9();
  if (run("T10")) await T10(speech);
  if (run("T11")) await T11(speech);
  if (run("T12")) await T12(speech);

  const meanInfer = inferTimes.reduce((a, b) => a + b, 0) / Math.max(1, inferTimes.length);
  const p95Infer = percentile(inferTimes, 0.95);
  const meanProc = procTimes.reduce((a, b) => a + b, 0) / Math.max(1, procTimes.length);
  const p95Proc = percentile(procTimes, 0.95);
  const perfPass = meanInfer < 8 && p95Infer < 8;
  console.log(
    `\n${perfPass ? "PASS" : "FAIL"}  PERF  Silero inference per frame: mean ${meanInfer.toFixed(3)} ms, p95 ${p95Infer.toFixed(3)} ms ` +
      `(target < 8 ms; ${inferTimes.length} inferences)\n` +
      `      whole-pipeline per frame (AEC + Gate 0 + VAD + boost): mean ${meanProc.toFixed(3)} ms, p95 ${p95Proc.toFixed(3)} ms ` +
      `(${procTimes.length} frames; inferred ${pct(inferTimes.length / Math.max(1, procTimes.length))})`
  );

  console.log("\n| Test | Result | Measured |\n| :-- | :-- | :-- |");
  for (const r of results) console.log(`| ${r.id} | ${r.pass ? "PASS" : "FAIL"} | ${r.metrics} |`);
  console.log(`| PERF | ${perfPass ? "PASS" : "FAIL"} | infer mean ${meanInfer.toFixed(2)} ms, p95 ${p95Infer.toFixed(2)} ms (< 8) |`);
  console.log(`\nwall time ${((Date.now() - t0) / 1000).toFixed(1)} s`);

  if (JSON_OUT) {
    fs.writeFileSync(
      JSON_OUT,
      JSON.stringify({ results, perf: { meanInfer, p95Infer, meanProc, p95Proc, inferences: inferTimes.length } }, null, 2)
    );
  }
  const allPass = results.every((r) => r.pass) && perfPass;
  process.exitCode = allPass ? 0 : 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 2;
});
