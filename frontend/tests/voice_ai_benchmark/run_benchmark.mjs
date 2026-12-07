#!/usr/bin/env node
/**
 * CloudMask local voice-AI synthetic benchmark (docs/LOCAL_VOICE_AI_DESIGN.md §8.1, T1–T6).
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
  airConditioner,
  backgroundNoise,
  chairScrape,
  cough,
  dbToAmp,
  dentalDrill,
  doorSlam,
  makeReference,
  meanSquare,
  mixInto,
  nearbyTalker,
  powDb,
  roomEcho,
  wallTransmit,
} from "./synth.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND = path.resolve(HERE, "..", "..");
const VOICE_SRC = path.join(FRONTEND, "src", "audio", "voice");
const BUILD_DIR = path.join(FRONTEND, "node_modules", ".cache", "voice_ai_benchmark");
const MODEL_PATH = path.join(FRONTEND, "public", "ml", "silero_vad_v5.onnx");
const WASM_PATH = path.join(FRONTEND, "public", "ml", "ort", "ort-wasm-simd-threaded.wasm");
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
 */
async function runPipeline(mic, ref, hooks = {}) {
  const detector = new SileroVadDetector();
  await detector.init({ modelUrl: "/ml/silero_vad_v5.onnx", modelBytes, wasmBinary });
  const pipe = new mod.VoiceAiPipeline(detector);
  const nFrames = Math.floor(Math.min(mic.length, ref.length) / FRAME);
  const tr = {
    n: nFrames,
    boost: new Float32Array(nFrames),
    prob: new Float32Array(nFrames),
    excess: new Float32Array(nFrames),
    delayMs: new Float32Array(nFrames),
    calibrating: new Uint8Array(nFrames),
    active: new Uint8Array(nFrames), // SPEAKING | HANGOVER
    inferred: new Uint8Array(nFrames),
  };
  const m = new Float32Array(FRAME);
  const r = new Float32Array(FRAME);
  for (let i = 0; i < nFrames; i++) {
    hooks.beforeFrame?.(i, pipe);
    m.set(mic.subarray(i * FRAME, (i + 1) * FRAME));
    r.set(ref.subarray(i * FRAME, (i + 1) * FRAME));
    const res = await pipe.processFrame(m, r);
    tr.boost[i] = res.boostDb;
    tr.prob[i] = res.speechProb;
    tr.excess[i] = res.excessDb;
    tr.delayMs[i] = res.delayMs;
    tr.calibrating[i] = res.calibrating ? 1 : 0;
    tr.active[i] = res.state !== "IDLE" ? 1 : 0;
    tr.inferred[i] = res.inferred ? 1 : 0;
    if (res.inferred) inferTimes.push(res.inferMs);
    procTimes.push(res.procMs);
  }
  if (pipe.consecutiveInferErrors > 0) throw new Error("inference errors during run");
  await pipe.dispose();
  return tr;
}

// ---------------------------------------------------------------------------
// 4. Scene helpers
// ---------------------------------------------------------------------------

const MASKER_DB = -22; // reference RMS (dBFS)
const ECHO_GAIN_DB = -10; // speaker → mic room attenuation
const BG_DB = -64;

function selfOutput(mode, seconds, seed, { delayMs, jitterMs = 0, refGain = null }) {
  const ref = makeReference(mode, seconds, seed, MASKER_DB);
  if (refGain) for (let i = 0; i < ref.length; i++) ref[i] *= refGain(i);
  const echo = roomEcho(ref, { delayMs, jitterMs, gainDb: ECHO_GAIN_DB, seed: seed + 11 });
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
    parts.push(`${mode}: max ${f2(mx)} dB, active ${act}f, delay ${f2(tr.delayMs[tr.n - 1])} ms${activeSegments(tr)}`);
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

/** Speech-in-self-output scene shared by T3/T4. */
async function speechScene(speech, talkerFx, snrDb, mode, seed, echoOpts) {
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
  const tr = await runPipeline(mic, ref);
  const truth = speechFrames(placed, tr.n);
  let tp = 0;
  let pos = 0;
  let fp = 0;
  let neg = 0;
  let vadHit = 0;
  const s = firstNonCal(tr);
  for (let i = s; i < tr.n; i++) {
    if (truth[i]) {
      pos++;
      tp += tr.active[i];
      vadHit += tr.prob[i] >= 0.42 ? 1 : 0;
    } else {
      neg++;
      fp += tr.active[i];
    }
  }
  return { tr, tpr: tp / pos, vadTpr: vadHit / pos, peak: maxOf(tr.boost), pos, fpNonSpeech: fp / Math.max(1, neg) };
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
    parts.push(`${label}/${mode}: TPR ${pct(r.tpr)} (raw VAD ${pct(r.vadTpr)}, ${r.pos} speech frames), peak ${f2(r.peak)} dB`);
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
    parts.push(`${label}/${mode}: TPR ${pct(r.tpr)} (raw VAD ${pct(r.vadTpr)}, ${r.pos} speech frames), peak ${f2(r.peak)} dB`);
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
